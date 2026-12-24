// Applies the saved theme, brightness and text choices before the first paint.
// It is an external, blocking classic script (not inline, so the content
// security policy is unchanged) and it only ever sets attributes, each to a
// value listed here. With nothing saved the stylesheet uses the default theme
// and follows the system setting. Storage may be blocked.
try {
  const root = document.documentElement.dataset;
  const choices = {
    theme: ["crewplane.theme", ["light", "dark"]],
    palette: ["crewplane.palette", ["instrument", "amber", "paper"]],
    text: ["crewplane.text", ["mono"]],
  };
  for (const [name, [key, allowed]] of Object.entries(choices)) {
    const value = window.localStorage.getItem(key);
    if (allowed.includes(value)) root[name] = value;
  }
} catch {
  // No storage: the defaults apply.
}
