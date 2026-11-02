import {
  ApartmentOutlined,
  AuditOutlined,
  FolderOpenOutlined,
  ArrowUpOutlined,
  TeamOutlined,
} from "@ant-design/icons";
import wiseLogoUrl from "../../../app-icon.png";
import { useState } from "react";
import { ExecutionEnvironmentSetup } from "./ExecutionEnvironmentSetup";
import "./index.css";

export interface WorkspaceWelcomeLandingProps {
  onAddWorkspace: () => void;
  onAddStandaloneRepo: () => void;
}

export function WorkspaceWelcomeLanding({
  onAddWorkspace,
  onAddStandaloneRepo,
}: WorkspaceWelcomeLandingProps) {
  const [runtimeReady, setRuntimeReady] = useState(false);
  return (
    <div className="app-workspace-welcome-landing" role="region" aria-label="欢迎使用 Wise">
      <div className="app-workspace-welcome-landing__backdrop" aria-hidden="true" />
      <div className="app-workspace-welcome-landing__drag" data-tauri-drag-region aria-hidden="true" />
      <header className="app-workspace-welcome-landing__brand">
        <img src={wiseLogoUrl} alt="" width={28} height={28} draggable={false} />
        <strong>Wise</strong><span>AI 工作台</span>
      </header>

      <main className="app-workspace-welcome-landing__shell">
        <section className="app-workspace-welcome-landing__hero" aria-labelledby="welcome-title">
          <div className="app-workspace-welcome-landing__intro">
            <p className="app-workspace-welcome-landing__eyebrow">想法，从这里成为作品</p>
            <h1 id="welcome-title">开启下一件<br /><span>有价值的事。</span></h1>
            <p className="app-workspace-welcome-landing__mission">连接你的工作区，与 Agent 一起思考、构建、交付。</p>
          </div>
          <div className="app-workspace-welcome-landing__art" aria-hidden="true">
            <div className="app-workspace-welcome-landing__orbit app-workspace-welcome-landing__orbit--a" />
            <div className="app-workspace-welcome-landing__orbit app-workspace-welcome-landing__orbit--b" />
            <div className="app-workspace-welcome-landing__orbit app-workspace-welcome-landing__orbit--c" />
            <div className="app-workspace-welcome-landing__emblem"><img src={wiseLogoUrl} alt="" draggable={false} /></div>
            <span className="app-workspace-welcome-landing__satellite app-workspace-welcome-landing__satellite--blue" />
            <span className="app-workspace-welcome-landing__satellite app-workspace-welcome-landing__satellite--green" />
            <span className="app-workspace-welcome-landing__art-caption">IDEA → BUILD → SHIP</span>
          </div>
        </section>

        <ExecutionEnvironmentSetup onReadyChange={setRuntimeReady} />
        <div className="app-workspace-welcome-landing__section-heading"><h2>从一个工作区开始</h2><span>本地仓库 · 多仓协作</span></div>
        <div className="app-workspace-welcome-landing__cards">
          <button disabled={!runtimeReady} title="选择文件夹，打开本地仓库" type="button" className="app-workspace-welcome-landing__card app-workspace-welcome-landing__card--primary" onClick={() => { if (runtimeReady) onAddStandaloneRepo(); }}>
            <span className="app-workspace-welcome-landing__card-top"><FolderOpenOutlined /><span className="app-workspace-welcome-landing__badge">在此设备</span></span>
            <span className="app-workspace-welcome-landing__card-title">打开本地仓库</span>
            <span className="app-workspace-welcome-landing__card-desc">从熟悉的项目出发，<br />让想法进入下一步。</span>
            <span className="app-workspace-welcome-landing__card-footer">选择文件夹<ArrowUpOutlined /></span>
          </button>
          <button disabled={!runtimeReady} title="创建多仓库协作工作区" type="button" className="app-workspace-welcome-landing__card" onClick={() => { if (runtimeReady) onAddWorkspace(); }}>
            <span className="app-workspace-welcome-landing__card-top"><ApartmentOutlined /><span className="app-workspace-welcome-landing__badge">多仓 Hub</span></span>
            <span className="app-workspace-welcome-landing__card-title">创建协作工作区</span>
            <span className="app-workspace-welcome-landing__card-desc">汇聚多个仓库与 Agent，<br />编排协作，让工作有序推进。</span>
            <span className="app-workspace-welcome-landing__card-footer">创建工作区<ArrowUpOutlined /></span>
          </button>
        </div>
        <p className="app-workspace-welcome-landing__footnote">工作区汇聚会话、文件与运行记录。你可以随时在侧栏添加更多仓库。</p>
        <ul className="app-workspace-welcome-landing__highlights" aria-label="核心能力">
          <li><TeamOutlined />多 Agent 协作</li>
          <li><ApartmentOutlined />工作流与自动化</li>
          <li><AuditOutlined />过程与成果溯源</li>
        </ul>
      </main>
      <footer className="app-workspace-welcome-landing__footer"><span>留给创造，更多空间。</span><span>WISE / WORKSPACE</span></footer>
    </div>
  );
}
