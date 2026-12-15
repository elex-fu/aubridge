import { useEffect, useState } from "react";
import { cherryStudio } from "./api";

export const isCherryStudioName = (name: string) => /^cherry\s*studio$/i.test(name.trim());

export function OpenCherryStudio({ beforeOpen }: { beforeOpen?: () => void }) {
  const [available, setAvailable] = useState(false);
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    async function detect() {
      const found = await cherryStudio(false).catch(() => false);
      if (active) setAvailable(found);
    }
    void detect();
    window.addEventListener("focus", detect);
    return () => { active = false; window.removeEventListener("focus", detect); };
  }, []);
  async function open() {
    beforeOpen?.();
    setOpening(true); setError("");
    try {
      if (!await cherryStudio(true)) {
        setAvailable(false); setError("未找到 Cherry Studio。请手动打开应用继续。");
      }
    } catch {
      setError("未能打开 Cherry Studio。请手动打开应用继续。");
    } finally { setOpening(false); }
  }
  return <>{available && <button type="button" className="ghost" disabled={opening} onClick={() => void open()}>打开 Cherry Studio</button>}
    {error && <span role="alert">{error}</span>}</>;
}
