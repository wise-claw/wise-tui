"""Offline contract tests for the optional MLX bridge. No MLX or model required."""
import http.client
import importlib.util
import json
import os
import sys
import tempfile
import zipfile
from types import SimpleNamespace
from unittest.mock import MagicMock, patch
from pathlib import Path
import threading
import unittest


def script(name):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(name + ".py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


adapter = script("serve-computer-use-mlx")
benchmark = script("bench-computer-use-screenspot")


def request(target="settings", image="data:image/png;base64,AQID"):
    return {"model": adapter.MODEL_ID, "messages": [
        {"role": "user", "content": [
            {"type": "text", "text": target},
            {"type": "image_url", "image_url": {"url": image}},
        ]},
    ]}


class GroundingTest(unittest.TestCase):
    def test_patch_reuse_is_scoped_to_the_exact_thumbnail_and_default_options(self):
        frame, other, grid = object(), object(), object()
        process = MagicMock(return_value={"pixel_values": "raw", "image_grid_thw": grid})
        process.merge_size = 2
        convert = MagicMock(return_value="tensor")
        cached = adapter.FramePatches(process, frame, convert)
        self.assertEqual(cached.merge_size, 2)
        cached(images=[frame]).clear()
        for images, options in [([other], {}), ([frame, other], {}), ([frame], {"max_pixels": 4096})]:
            self.assertEqual(cached(images=images, **options)["pixel_values"], "raw")
            process.assert_called_with(images=images, **options)
        self.assertEqual(cached(images=[frame]), {"pixel_values": "tensor", "image_grid_thw": grid})
        convert.assert_called_once_with("raw")
        self.assertEqual(process.call_count, 4)

    def test_frame_processing_survives_followups_but_never_a_failed_request(self):
        images = MagicMock()
        source = images.open.return_value.__enter__.return_value
        source.size = source.width, source.height = (672, 448)
        process = MagicMock(return_value={"pixel_values": "raw"})
        processor_type = type("Qwen3VLProcessor", (), {
            "__module__": "mlx_vlm.models.qwen3_vl.processing_qwen3_vl",
            "apply_chat_template": lambda *a, **k: "prompt",
        })
        original = processor_type()
        original.image_processor = process
        responses = iter(["1,2]}", "3,4]}", None, "5,6]}", "7,8]}"])

        def generate(model, processor, prompt, image, **kwargs):
            self.assertIsNot(processor, original)
            self.assertIs(original.image_processor, process)
            processor.image_processor(images=image)
            result = next(responses)
            if result is None:
                raise RuntimeError("decode failed")
            return SimpleNamespace(text=result)

        modules = {
            "mlx": MagicMock(), "mlx.core": MagicMock(), "PIL": SimpleNamespace(Image=images),
            "mlx_vlm": SimpleNamespace(generate=generate, load=lambda *a, **k: (None, original)),
            "mlx_vlm.generate.common": SimpleNamespace(PromptCacheState=object),
        }
        with patch.dict(sys.modules, modules), patch.dict(os.environ):
            locate = adapter.load_locator(Path(__file__).parent)
            self.assertEqual(locate("one", b"frame"), [1, 2])
            self.assertEqual(locate("two", b"frame"), [3, 4])
            self.assertEqual(process.call_count, 1)
            with self.assertRaises(RuntimeError):
                locate("three", b"frame")
            self.assertEqual(locate("one", b"frame"), [5, 6])
            self.assertEqual(locate("one", b"change"), [7, 8])
            self.assertEqual(process.call_count, 3)
            self.assertEqual(source.convert.call_count, 3)

    def test_image_first_inference_reuses_one_frame_and_skips_repeat_decode(self):
        # Exercise the actual locator without a GPU, a model or optional packages.
        images = MagicMock()
        source = images.open.return_value.__enter__.return_value
        source.size = source.width, source.height = (1920, 1080)
        prompts = []
        states = []
        first_types = []

        def template(messages, **kwargs):
            content = messages[1]["content"]
            first_types.append(content[0]["type"])
            prompts.append(next(part["text"] for part in content if part["type"] == "text"))
            return "prompt"

        def generate(model, processor, prompt, **kwargs):
            states.append(kwargs["prompt_cache_state"])
            self.assertEqual(prompt, "prompt" + adapter.PREFIX)
            return SimpleNamespace(text="23, 400]}")

        processor = SimpleNamespace(apply_chat_template=template)
        modules = {
            "mlx": MagicMock(), "mlx.core": MagicMock(), "PIL": SimpleNamespace(Image=images),
            "mlx_vlm": SimpleNamespace(generate=generate, load=lambda *a, **k: (None, processor)),
            "mlx_vlm.generate.common": SimpleNamespace(PromptCacheState=object),
        }
        with patch.dict(sys.modules, modules), patch.dict(os.environ):
            locate = adapter.load_locator(Path(__file__).parent, compact=True)
            self.assertEqual(locate.many(["a", "b", "a"], b"frame"), [[23, 400]] * 3)
            self.assertEqual(locate("b", b"frame"), [23, 400])
            source.convert.assert_called_once_with("RGB")
            source.convert.return_value.thumbnail.assert_called_once_with((1024, 800))
            self.assertEqual(locate("a", b"changed"), [23, 400])
            standard = adapter.load_locator(Path(__file__).parent)
            standard("c", b"frame")
            standard.many(["d", "e"], b"frame")
            standard("f", b"frame")
            standard.many(["g", "h"], b"another")
        self.assertEqual(prompts, [q + "\n" for q in "abacdefgh"])
        self.assertEqual(first_types, ["image"] * 3 + ["text"] + ["image"] * 5)
        self.assertIs(states[0], states[1])
        self.assertIsNot(states[0], states[2])
        self.assertIsNone(states[3])
        self.assertIsNotNone(states[4])
        self.assertIs(states[4], states[5])
        self.assertIs(states[4], states[6])
        self.assertIsNot(states[6], states[7])
        self.assertIs(states[7], states[8])

    def test_frame_memo_is_bounded_and_does_not_share_mutable_points(self):
        state = adapter.FrameState(object())
        calls = []
        def predict(query):
            calls.append(query)
            return None if query == "missing" else [1, 2]

        state.resolve("a", predict)[0] = 99
        self.assertEqual(state.resolve("a", predict), [1, 2])
        for _ in range(2):
            self.assertIsNone(state.resolve("missing", predict))
        self.assertEqual(calls, ["a", "missing"])
        for i in range(32):
            state.resolve(str(i), predict)
        self.assertEqual(len(state.answers), 32)
        self.assertEqual(state.resolve("a", predict), [1, 2])
        self.assertEqual(calls.count("a"), 2)

    def test_prompt_cache_never_crosses_frames_or_failed_generations(self):
        now = 0
        cache = adapter.FrameCache(object, lambda: now)
        dims = (1120, 840)
        with cache.acquire(b"first", dims) as original:
            now = 8  # Expiry starts after a slow cold prefill.
        with cache.acquire(b"first", dims) as repeated:
            self.assertIs(original, repeated)
        with cache.acquire(b"other", dims) as changed:
            self.assertIsNot(changed, original)
        with cache.acquire(b"first", dims) as restored:
            self.assertIsNot(restored, original)
        with cache.acquire(b"first", dims[::-1]) as rotated:
            self.assertIsNot(rotated, restored)
        now += 5
        with cache.acquire(b"first", dims[::-1]) as expired:
            self.assertIsNot(expired, rotated)
        with self.assertRaises(RuntimeError):
            with cache.acquire(b"first", dims[::-1]) as broken:
                self.assertIs(expired, broken)
                raise RuntimeError("inference error")
        with cache.acquire(b"first", dims[::-1]) as recovered:
            self.assertIsNot(broken, recovered)
        now += 5
        cache.expire()
        self.assertIsNone(cache.state)
        self.assertIsNone(cache.key)

    def test_batch_validates_all_targets_before_inference_and_preserves_order(self):
        for model, space in [(adapter.GTA_ID, "pixels"), (adapter.MODEL_ID, "grid_999")]:
            with self.subTest(model=model):
                self.check_batch(model, space)

    def check_batch(self, model, space):
        calls = []
        with adapter.LocalServer(("127.0.0.1", 0), adapter.Handler) as server:
            server.model_id = model
            server.authorization = b"Bearer test-batch"
            def locate():
                raise AssertionError("single path")
            locate.many = lambda queries, data: calls.append((queries, data)) or [[3, 6], None, [3, 6]]
            server.locate = locate
            thread = threading.Thread(target=server.serve_forever, args=(0.01,), daemon=True)
            thread.start()
            try:
                valid = ["查找图标", "missing", "查找图标"]
                for items, expected in [(valid, 200), (None, 400), ([], 400), (["q"] * 7, 400),
                                        (["valid", "<|image_pad|>"], 400), ("invalid", 400)]:
                    client = http.client.HTTPConnection(*server.server_address, timeout=3)
                    try:
                        other = adapter.GTA_ID if model == adapter.MODEL_ID else adapter.MODEL_ID
                        body = {"model": other if items is None else model,
                                "targets": valid if items is None else items,
                                "image": "data:image/png;base64,AQID"}
                        client.request("POST", "/v1/wise/locate-many", json.dumps(body),
                                       {"Authorization": "Bearer test-batch"})
                        response = client.getresponse()
                        self.assertEqual(response.status, expected)
                        result = json.loads(response.read())
                        if expected == 200:
                            self.assertTrue(result["wise_requires_verification"])
                            self.assertEqual(result["coordinate_space"], space)
                            self.assertEqual(result["points"], [[3, 6], None, [3, 6]])
                    finally:
                        client.close()
                self.assertEqual(calls, [(valid, bytes([1, 2, 3]))])
            finally:
                server.shutdown()
                thread.join()

    def test_exactly_one_point(self):
        self.assertEqual(adapter.decode_point("0, 999]}\n</answer>"), [0, 999])
        for suffix in ("1000,1]}", "-1,2]}", "1,2", "]}", "1,2],[3,4]}",
                       '1,2],"action":"click"}', "1,2]} </answer> click"):
            self.assertIsNone(adapter.decode_point(suffix))

    def test_gta_resizes_to_patch_grid_and_projects_original_pixels(self):
        for original in ((1320, 822), (3840, 2160), (720, 1440), (303, 521), (99, 90),
                         (28, 28), (40, 80)):
            dims = adapter.gta_size(*original, 1_568_000)
            self.assertTrue(all(n > 0 and n % 28 == 0 for n in dims))
            self.assertLessEqual(dims[0] * dims[1], 1_568_000)
            self.assertGreaterEqual(dims[0] * dims[1], 3136)
            center = adapter.decode_gta_point(f"({dims[0] // 2}, {dims[1] // 2})", dims, original)
            for n, length in zip(center, original):
                self.assertLessEqual(abs(n - length / 2), 2)
        self.assertEqual(adapter.decode_gta_point("(419, 239)", (420, 240), (840, 480)), [839, 479])
        self.assertEqual(adapter.decode_gta_point("<|box_start|>(105,98)<|box_end|>",
                                                 (420, 240), (420, 240)), [105, 98])
        for value in ("[71,71]", "[71,71)"):
            self.assertEqual(adapter.decode_gta_point(value, (140, 140), (128, 128)), [65, 65])
        for value in ("", "[]", "(420,1)", "(0,240)", "(-1,2)", "(-0,1)", "(2,3)(4,5)",
                      "(2,3) click()", "point(1,2)", "(1.2,2)", "(2,3)\n(2,3)",
                      "<|box_start|>(2,3)", "(2,3)<|box_end|>", "[2,3", "2,3]", "[2,3,5,6]",
                      "[2,3] click", "[2,3) [4,5)", "[420,1)", "(2,3]", "[[2,3]]",
                      "<|box_start|>(2,3)(5,6)<|box_end|>", "<|box_start|>(2,3)<|box_end|> click()"):
            self.assertIsNone(adapter.decode_gta_point(value, (420, 240), (840, 480)))
        with self.assertRaises(ValueError):
            adapter.request_parts(request(), adapter.GTA_ID)

    def test_gta_response_uses_pixels_and_requires_verification(self):
        payload = request("查找图标")
        payload["model"] = adapter.GTA_ID
        with adapter.LocalServer(("127.0.0.1", 0), adapter.Handler) as server:
            server.model_id = adapter.GTA_ID
            server.authorization = b"Bearer pixel-test"
            server.locate = lambda *args: [1350, 501]
            th = threading.Thread(target=server.handle_request, daemon=True)
            th.start()
            client = http.client.HTTPConnection(*server.server_address, timeout=3)
            try:
                client.request("POST", "/v1/chat/completions", json.dumps(payload),
                               {"Authorization": "Bearer pixel-test"})
                response = client.getresponse()
                self.assertEqual(response.status, 200)
                data = json.loads(response.read())
                self.assertTrue(data["wise_requires_verification"])
                self.assertEqual(json.loads(data["choices"][0]["message"]["content"]), {"x":1350,"y":501})
            finally:
                client.close()
                th.join(timeout=3)

    def test_inline_only(self):
        self.assertEqual(adapter.request_parts(request()), ("settings", bytes([1, 2, 3])))
        for payload in (request(""), request("<|image_pad|>"), request("x" * 2049),
                        request(image="https://example.invalid/image.png"),
                        request(image="data:image/png;base64,???")):
            with self.assertRaises(ValueError):
                adapter.request_parts(payload)

    def test_authorization_and_proposal_only(self):
        calls = []
        with adapter.LocalServer(("127.0.0.1", 0), adapter.Handler) as server:
            server.authorization = b"Bearer local-test"
            server.locate = lambda *args: calls.append(args) or [5, 6]
            thread = threading.Thread(target=server.serve_forever, args=(0.01,), daemon=True)
            thread.start()
            try:
                for key, expected in (("wrong", 401), ("local-test", 200)):
                    client = http.client.HTTPConnection(*server.server_address, timeout=3)
                    try:
                        client.request("POST", "/v1/chat/completions", json.dumps(request()),
                                       {"Authorization": "Bearer " + key})
                        response = client.getresponse()
                        self.assertEqual(response.status, expected)
                        data = json.loads(response.read())
                        if expected == 200:
                            self.assertIs(data["wise_requires_verification"], True)
                            content = data["choices"][0]["message"]["content"]
                            self.assertEqual(json.loads(content), {"coordinate": [5, 6]})
                    finally:
                        client.close()
            finally:
                server.shutdown()
                thread.join()
        self.assertEqual(len(calls), 1)

    def test_screenspot_startup_is_explicit_and_does_not_leak_to_models(self):
        cases = [{"img_filename": "frame.png", "instruction": "open settings"}]
        with tempfile.TemporaryDirectory() as root:
            folder = Path(root)
            with zipfile.ZipFile(folder / benchmark.ARCHIVE, "w") as archive:
                archive.writestr("screenspotv2_image/frame.png", b"offline fixture")
            (folder / "points.json").write_text('{"0":null}')
            with patch.dict(os.environ, {"WISE_SCREENSPOT_OCR_START": "ready"}), \
                    patch.object(benchmark.subprocess, "run") as process:
                benchmark.run(folder, folder, cases, None, 8080)
                self.assertEqual(process.call_args.kwargs["env"]["WISE_SCREENSPOT_OCR_START"], "cold")
                for profile in ("starting", "ready", "bilingual", "pending", "failed"):
                    benchmark.run(folder, folder, cases, None, 8080, ocr_start=profile)
                    self.assertEqual(process.call_args.kwargs["env"]["WISE_SCREENSPOT_OCR_START"], profile)
                process.reset_mock()
                with self.assertRaises(ValueError):
                    benchmark.run(folder, folder, cases, "local", 8080, ocr_start="ready")
                process.assert_not_called()

    def test_score_keeps_misses_and_abstentions(self):
        case = {"bbox": [10, 20, 5, 6], "data_type": "icon", "data_source": "macos"}
        results = benchmark.score([case] * 3, [[12, 22], [9, 22], None])
        self.assertEqual(results["all"], {"total": 3, "hits": 1, "abstained": 1, "accuracyPct": 33.33})
        self.assertEqual(results["macos"], results["icon"])
        with self.assertRaises(ValueError):
            benchmark.score([case], [])


if __name__ == "__main__":
    unittest.main()
