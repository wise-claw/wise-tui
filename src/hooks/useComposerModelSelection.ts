import { useState } from "react";
import type { SessionExecutionEngine } from "../constants/sessionExecutionEngine";
import {
  engineModelDomain,
  resolveEngineSwitchComposerModel,
  resolveNewSessionComposerModel,
} from "../utils/newSessionComposerDefaults";

/** 在子树渲染前隔离会话/执行环境，旧模型不能成为新环境菜单的候选项。 */
export function useComposerModelSelection(
  sessionId: string,
  engine: SessionExecutionEngine,
  sessionModel?: string | null,
) {
  const normalizedSessionModel = sessionModel?.trim() || "";
  const [model, setModel] = useState(
    () => normalizedSessionModel || resolveNewSessionComposerModel(engine),
  );
  const [prevScope, setPrevScope] = useState(() => ({
    sessionId,
    engine,
    sessionModel: normalizedSessionModel,
  }));

  if (prevScope.sessionId !== sessionId || prevScope.engine !== engine) {
    const sameSession = prevScope.sessionId === sessionId;
    const domainChanged =
      sameSession && engineModelDomain(prevScope.engine) !== engineModelDomain(engine);
    // 同一会话跨模型域切换执行环境时，若 session.model 仍是上一环境的残留值，
    // 直接解析目标环境最后选择的模型（而非把旧模型带入新环境）。
    const staleCrossDomainModel =
      domainChanged &&
      Boolean(normalizedSessionModel) &&
      (normalizedSessionModel === prevScope.sessionModel || normalizedSessionModel === model);
    const nextModel = staleCrossDomainModel
      ? resolveEngineSwitchComposerModel(engine, null, prevScope.engine)
      : normalizedSessionModel ||
        (sameSession
          ? resolveEngineSwitchComposerModel(engine, null, prevScope.engine)
          : resolveNewSessionComposerModel(engine));
    setPrevScope({ sessionId, engine, sessionModel: normalizedSessionModel });
    setModel(nextModel);
    return [nextModel, setModel] as const;
  }

  if (prevScope.sessionModel !== normalizedSessionModel) {
    const nextModel = normalizedSessionModel || resolveNewSessionComposerModel(engine);
    setPrevScope({ sessionId, engine, sessionModel: normalizedSessionModel });
    setModel(nextModel);
    return [nextModel, setModel] as const;
  }

  return [model, setModel] as const;
}
