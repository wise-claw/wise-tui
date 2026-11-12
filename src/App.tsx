import { lazyWithRetry } from "./utils/lazyWithRetry";
import { Suspense } from "react";
import { WorkspaceViewportLoading } from "./components/WorkspaceViewportLoading";

const appImplModule = import("./AppImpl");

const LazyAppImpl = lazyWithRetry(() => appImplModule);

export default function App() {
  return (
    <Suspense fallback={<WorkspaceViewportLoading />}>
      <LazyAppImpl />
    </Suspense>
  );
}
