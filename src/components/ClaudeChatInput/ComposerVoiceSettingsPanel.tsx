import { DownloadOutlined } from "@ant-design/icons";
import { Button, Progress, Segmented, Switch, Tag } from "antd";
import type { ComposerSpeechEngine } from "../../constants/composerSpeech";
import {
  type ComposerSpeechEnginePreference,
  type ComposerSpeechPreferencesV1,
  type SenseVoiceLanguagePreference,
} from "../../constants/composerSpeechPreferences";
import type { ComposerSherpaSpeechCapabilities } from "../../services/composerSherpaSpeech";
import { composerSpeechEnginePreferenceLabel } from "../../utils/composerSpeechEngine";
import { SENSE_VOICE_LANGUAGE_OPTIONS } from "../../utils/senseVoiceLang";

const ENGINE_OPTIONS: ComposerSpeechEnginePreference[] = [
  "auto",
  "sensevoice",
  "web",
];

function activeEngineLabel(engine: ComposerSpeechEngine | null): string {
  if (engine === "sensevoice") return "SenseVoice";
  return "Web";
}

function sherpaProviderLabel(caps: ComposerSherpaSpeechCapabilities | null): string | null {
  if (!caps?.activeProvider) return null;
  if (caps.activeProvider === "coreml") return "CoreML";
  if (caps.activeProvider === "cpu") return "CPU";
  return caps.activeProvider;
}

function voiceHotkeyLabel(): string {
  if (typeof navigator !== "undefined" && /Mac/i.test(navigator.userAgent)) return "⌥V";
  return "Alt+V";
}

export interface ComposerVoiceSettingsPanelProps {
  speechPrefs: ComposerSpeechPreferencesV1;
  updateSpeechPrefs: (patch: Partial<ComposerSpeechPreferencesV1>) => Promise<ComposerSpeechPreferencesV1>;
  activeEngine: ComposerSpeechEngine | null;
  sherpaSpeechCaps: ComposerSherpaSpeechCapabilities | null;
  sherpaModelsDownloading: boolean;
  sherpaDownloadProgress: number | null;
  sherpaDownloadError: string | null;
  onDownloadSherpaModels: () => void;
  onCancelSherpaDownload: () => void;
}

export function ComposerVoiceSettingsPanel({
  speechPrefs,
  updateSpeechPrefs,
  activeEngine,
  sherpaSpeechCaps,
  sherpaModelsDownloading,
  sherpaDownloadProgress,
  sherpaDownloadError,
  onDownloadSherpaModels,
  onCancelSherpaDownload,
}: ComposerVoiceSettingsPanelProps) {
  const sherpaDownloading =
    sherpaModelsDownloading || sherpaSpeechCaps?.downloading === true;
  const sherpaReady = sherpaSpeechCaps?.modelsInstalled === true;
  const showSenseVoiceLang =
    speechPrefs.speechEngineMode === "sensevoice" ||
    speechPrefs.speechEngineMode === "auto" ||
    activeEngine === "sensevoice";
  const providerLabel = sherpaProviderLabel(sherpaSpeechCaps);

  const handleEngineSelect = (mode: ComposerSpeechEnginePreference) => {
    void updateSpeechPrefs({ speechEngineMode: mode });
  };

  return (
    <div className="app-composer-voice-panel" onClick={(ev) => ev.stopPropagation()}>
      <header className="app-composer-voice-panel__header">
        <span className="app-composer-voice-panel__title">语音听写</span>
        <Tag variant="filled" className="app-composer-voice-panel__engine-tag">
          {activeEngineLabel(activeEngine)}
        </Tag>
      </header>

      <section className="app-composer-voice-panel__section">
        <div className="app-composer-voice-panel__section-label">识别引擎</div>
        <div className="app-composer-voice-panel__engine-grid">
          {ENGINE_OPTIONS.map((mode) => {
            const selected = speechPrefs.speechEngineMode === mode;
            return (
              <button
                key={mode}
                type="button"
                className={
                  selected
                    ? "app-composer-voice-panel__engine-chip app-composer-voice-panel__engine-chip--active"
                    : "app-composer-voice-panel__engine-chip"
                }
                onClick={() => handleEngineSelect(mode)}
              >
                {composerSpeechEnginePreferenceLabel(mode)}
              </button>
            );
          })}
        </div>

        {showSenseVoiceLang ? (
          <div className="app-composer-voice-panel__subsection">
            <div className="app-composer-voice-panel__section-label">语言</div>
            <Segmented<SenseVoiceLanguagePreference>
              block
              size="small"
              className="app-composer-voice-panel__segmented app-composer-voice-panel__lang-segmented"
              options={SENSE_VOICE_LANGUAGE_OPTIONS}
              value={speechPrefs.senseVoiceLang}
              onChange={(value) => void updateSpeechPrefs({ senseVoiceLang: value })}
            />
          </div>
        ) : null}

        {sherpaReady ? (
          <div className="app-composer-voice-panel__hint app-composer-voice-panel__hint--ok app-composer-voice-panel__hint--inline">
            已就绪{sherpaSpeechCaps?.modelVariant === "int8" ? " · INT8" : null}
            {providerLabel ? ` · ${providerLabel}` : null}
          </div>
        ) : sherpaDownloading ? (
          <div className="app-composer-voice-panel__download-progress">
            <Progress
              size="small"
              percent={sherpaDownloadProgress ?? undefined}
              status="active"
              showInfo={sherpaDownloadProgress != null}
            />
            <div className="app-composer-voice-panel__download-row">
              <span className="app-composer-voice-panel__hint">正在下载 SenseVoice 模型…</span>
              <Button
                type="link"
                size="small"
                danger
                className="app-composer-voice-panel__download-stop"
                onClick={onCancelSherpaDownload}
              >
                停止
              </Button>
            </div>
          </div>
        ) : sherpaDownloadError ? (
          <div className="app-composer-voice-panel__download-error">
            <span className="app-composer-voice-panel__hint app-composer-voice-panel__hint--error">
              {sherpaDownloadError}
            </span>
            <Button
              title="重试下载"
              type="link"
              size="small"
              icon={<DownloadOutlined />}
              className="app-composer-voice-panel__download"
              onClick={onDownloadSherpaModels}
            >
              重试下载
            </Button>
          </div>
        ) : (
          <Button
            title="下载 SenseVoice 模型"
            type="link"
            size="small"
            icon={<DownloadOutlined />}
            className="app-composer-voice-panel__download"
            onClick={onDownloadSherpaModels}
          >
            下载 SenseVoice 模型
          </Button>
        )}
      </section>

      <section className="app-composer-voice-panel__section app-composer-voice-panel__section--switches">
        <div className="app-composer-voice-panel__switch-grid">
          <div
            className="app-composer-voice-panel__switch-row"
            title="开启：用 AI 智能整理（纠错字、去口头语、补标点，保留全部原意）后再入框；关闭：仅本地整理。语音结果始终经过整理，不会写入原始转写。"
          >
            <span>AI 智能整理</span>
            <Switch
              size="small"
              checked={speechPrefs.speechPolishEnabled}
              onChange={(checked) => void updateSpeechPrefs({ speechPolishEnabled: checked })}
            />
          </div>
          <div
            className="app-composer-voice-panel__switch-row"
            title="开启：停顿后自动整理并发送；关闭：整理后仅入框，由你手动发送。"
          >
            <span>说完自动发送</span>
            <Switch
              size="small"
              checked={speechPrefs.sendMode === "silenceAutoSend"}
              onChange={(checked) =>
                void updateSpeechPrefs({ sendMode: checked ? "silenceAutoSend" : "manual" })
              }
            />
          </div>
        </div>
        <div className="app-composer-voice-panel__hint">
          {voiceHotkeyLabel()} 按住说话：任意应用中按住即对当前会话听写，松开自动整理入框；右键语音图标可配置。
        </div>
      </section>
    </div>
  );
}
