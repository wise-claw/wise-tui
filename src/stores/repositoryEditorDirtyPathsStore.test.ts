import { afterEach, expect, test } from "bun:test";
import {
  getRepositoryEditorDirtyDirsSnapshot,
  getRepositoryEditorDirtyPathsGeneration,
  getRepositoryEditorDirtyPathsSnapshot,
  resetRepositoryEditorDirtyPathsStoreForTests,
  setRepositoryEditorDirtyPaths,
} from "./repositoryEditorDirtyPathsStore";

afterEach(resetRepositoryEditorDirtyPathsStoreForTests);

test("closing one editor only releases its own paths and the final close resets the repository", () => {
  const first = Symbol();
  const second = Symbol();
  const empty = getRepositoryEditorDirtyPathsSnapshot("/repo");
  setRepositoryEditorDirtyPaths("/repo", new Set(["one/a", "shared"]), first);
  setRepositoryEditorDirtyPaths("/repo", new Set(["two/b", "shared"]), second);
  setRepositoryEditorDirtyPaths("/repo", new Set(), first);
  expect(getRepositoryEditorDirtyPathsSnapshot("/repo")).toEqual(new Set(["two/b", "shared"]));
  expect(getRepositoryEditorDirtyDirsSnapshot("/repo")).toEqual(new Set(["two"]));
  setRepositoryEditorDirtyPaths("/repo", new Set(), second);
  expect(getRepositoryEditorDirtyPathsSnapshot("/repo")).toBe(empty);
  expect(getRepositoryEditorDirtyDirsSnapshot("/repo").size).toBe(0);
  expect(getRepositoryEditorDirtyPathsGeneration("/repo")).toBe(0);
});
