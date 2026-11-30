// URL pública do frontend usada nos links de notificação/push.
// O deploy oficial é o GitHub Pages.
export const DEFAULT_SITE_URL = "https://ronilsondesouza045-beep.github.io/imvu-site";

const normalize = (value) => String(value || "").trim().replace(/\/+$/, "");

const configured =
  normalize(process.env.PUBLIC_SITE_URL) || normalize(process.env.SITE_URL);

export const SITE_URL = configured || DEFAULT_SITE_URL;
