import { useCallback, useEffect, useState } from "react";
import { loadWiseDefaultConfig, saveWiseDefaultConfig, WISE_WORKSPACE_REPOSITORY_NUMBERS_CHANGED } from "../services/wiseDefaultConfigStore";
const CHANGE_EVENT = WISE_WORKSPACE_REPOSITORY_NUMBERS_CHANGED;

export function useWorkspaceRepositoryNumbers() {
  const [visible, setVisible] = useState(true);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    let active = true;
    let revision = 0;
    const changed = (event: Event) => { revision++; setVisible((event as CustomEvent<boolean>).detail); };
    window.addEventListener(CHANGE_EVENT, changed);
    void loadWiseDefaultConfig().then(config => { if (active && revision === 0) setVisible(config.showRepositoryNumbersInWorkspaceList); })
      .catch(() => {})
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; window.removeEventListener(CHANGE_EVENT, changed); };
  }, []);
  const save = useCallback(async (next: boolean) => {
    setSaving(true);
    try { await saveWiseDefaultConfig({ showRepositoryNumbersInWorkspaceList: next }); setVisible(next); }
    finally { setSaving(false); }
  }, []);
  return { visible, loading, saving, save };
}
