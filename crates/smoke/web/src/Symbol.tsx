// Single-colour desktop symbols share the label's colour in both appearances.
const paths = {
  agents: "M5 3h4a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2ZM16 3h3a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2h-3a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2ZM5 14h4a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2ZM16 14h3a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2h-3a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2Z",
  providers: "M13 14a6 6 0 1 0-3-3L3 18v3h4v-3h3v-2l3-2ZM16 7h.01",
  models: "m12 3 10 5-10 5L2 8l10-5ZM2 12l10 5 10-5M2 16l10 5 10-5",
  proxy: "M5 8h14m-4-4 4 4-4 4m4 4H5l4-4m-4 4 4 4",
  tools: "M5 4h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V6q0-2 2-2Zm2 5 3 3-3 3m6 0h4",
  plugins: "M5 3h5v2a2 2 0 1 0 4 0V3h5v6h1a2 2 0 0 1 0 4h-1v7h-6v-2a2 2 0 1 0-4 0v2H4v-7h1a2 2 0 0 0 0-4H4V4Z",
  settings: "M3 7h4m4 0h10M3 17h10m4 0h4M11 7a2 2 0 1 1-4 0 2 2 0 1 1 4 0Zm6 10a2 2 0 1 1-4 0 2 2 0 1 1 4 0Z",
  plus: "M5 12h14M12 5v14", usage: "M4 20V12M12 20V4M20 20V8",
  check: "m4 12 5 5L20 6", refresh: "M20 11a8 8 0 1 0-2 7M20 4v7h-7",
  search: "M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0Zm-2 5 6 6",
  shield: "M12 2 3 6v6q1 7 9 10 8-3 9-10V6ZM8 12l3 3 5-6",
  message: "M7 4h10a5 5 0 0 1 5 5v4a5 5 0 0 1-5 5h-5l-6 3v-3a5 5 0 0 1-4-5V9a5 5 0 0 1 5-5Zm0 5h10M7 13h6",
};
export function SymbolIcon({ name, size = 17 }: { name: keyof typeof paths; size?: number }) {
  return <svg aria-hidden="true" className="symbol-icon" width={size} height={size} viewBox="0 0 24 24"
    fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinejoin="round" strokeLinecap="round"><path d={paths[name]}/></svg>;
}
