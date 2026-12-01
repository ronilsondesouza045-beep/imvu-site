import { Buffer } from "node:buffer";

/**
 * Estado persistente do presente de Natal no GitHub.
 *
 * O Render free tem disco efemero: qualquer restart/deploy apagaria o
 * SQLite local e liberaria todo mundo de novo. Para o bloqueio de 24h
 * sobreviver, o estado fica num arquivo JSON de um repositorio privado,
 * atualizado com compare-and-swap pelo SHA do GitHub.
 *
 * CHRISTMAS_DB=github:owner/repo/state/christmas.json
 * CHRISTMAS_GITHUB_TOKEN=token com Contents read/write no repo.
 */

const API = "https://api.github.com";
const USER_AGENT = "imvu-radar-natal";

export class GitHubStateError extends Error {
  constructor(message, status = 0) {
    super(message);
    this.name = "GitHubStateError";
    this.code = "GITHUB_STATE";
    this.status = status;
  }
}

export class GitHubStateConflictError extends GitHubStateError {
  constructor(message = "O estado do Natal foi alterado por outra instancia.") {
    super(message, 409);
    this.name = "GitHubStateConflictError";
    this.code = "GITHUB_CONFLICT";
  }
}

export function parseGitHubDb(value) {
  const text = String(value || "").trim();
  if (!/^github:/i.test(text)) return null;

  const rest = text.slice("github:".length).replace(/^\/+/, "");
  const parts = rest.split("/").filter(Boolean);
  if (parts.length < 3) {
    throw new Error(
      "CHRISTMAS_DB invalido. Use github:owner/repo/caminho/arquivo.json"
    );
  }

  const [owner, repo, ...pathParts] = parts;
  const path = pathParts.join("/");
  if (!owner || !repo || !path) {
    throw new Error(
      "CHRISTMAS_DB invalido. Use github:owner/repo/caminho/arquivo.json"
    );
  }

  return { owner, repo, path };
}

export function createGitHubStateStore({
  token,
  owner,
  repo,
  path,
  branch = "main",
  fetchImpl = globalThis.fetch,
  timeoutMs = 15_000,
  log = console,
} = {}) {
  const cleanToken = String(token || "").trim();
  const cleanOwner = String(owner || "").trim();
  const cleanRepo = String(repo || "").trim();
  const cleanPath = String(path || "").replace(/^\/+/, "");
  const cleanBranch = String(branch || "main").trim() || "main";

  if (!cleanToken) {
    throw new Error("CHRISTMAS_GITHUB_TOKEN ausente.");
  }
  if (!cleanOwner || !cleanRepo || !cleanPath) {
    throw new Error("Configuracao do estado do Natal no GitHub incompleta.");
  }
  if (typeof fetchImpl !== "function") {
    throw new Error("fetch indisponivel para o estado do Natal.");
  }

  const encodedPath = cleanPath.split("/").map(encodeURIComponent).join("/");
  const url = `${API}/repos/${encodeURIComponent(
    cleanOwner
  )}/${encodeURIComponent(cleanRepo)}/contents/${encodedPath}`;

  const baseHeaders = {
    Authorization: `Bearer ${cleanToken}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": USER_AGENT,
  };

  let sha = null;

  async function request(requestUrl, options = {}) {
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      Math.max(1_000, Number(timeoutMs) || 15_000)
    );
    try {
      return await fetchImpl(requestUrl, {
        ...options,
        headers: { ...baseHeaders, ...(options.headers || {}) },
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  async function load() {
    const response = await request(
      `${url}?ref=${encodeURIComponent(cleanBranch)}`,
      { method: "GET", cache: "no-store" }
    );

    if (response.status === 404) {
      sha = null;
      return { version: 1, claims: [] };
    }

    if (!response.ok) {
      const details = await response.text().catch(() => "");
      throw new GitHubStateError(
        `GitHub GET ${response.status}${details ? `: ${details.slice(0, 160)}` : ""}`,
        response.status
      );
    }

    const data = await response.json().catch(() => ({}));
    sha = data?.sha || null;
    const encoded = String(data?.content || "").replace(/\s+/g, "");
    if (!encoded) {
      return { version: 1, claims: [] };
    }

    let parsed = null;
    try {
      parsed = JSON.parse(Buffer.from(encoded, "base64").toString("utf8"));
    } catch (error) {
      throw new GitHubStateError(
        `Estado do Natal invalido no GitHub: ${error?.message || error}`,
        response.status
      );
    }

    return {
      version: 1,
      claims: Array.isArray(parsed?.claims) ? parsed.claims : [],
    };
  }

  async function save(state) {
    const body = JSON.stringify({
      version: 1,
      claims: Array.isArray(state?.claims) ? state.claims : [],
    });
    const payload = {
      message: "natal: atualizar controle de resgates",
      content: Buffer.from(body, "utf8").toString("base64"),
      branch: cleanBranch,
    };
    if (sha) payload.sha = sha;

    const response = await request(url, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });

    if (response.status === 409 || response.status === 422) {
      throw new GitHubStateConflictError();
    }

    if (!response.ok) {
      const details = await response.text().catch(() => "");
      throw new GitHubStateError(
        `GitHub PUT ${response.status}${details ? `: ${details.slice(0, 160)}` : ""}`,
        response.status
      );
    }

    const data = await response.json().catch(() => ({}));
    if (data?.content?.sha) sha = data.content.sha;
    log.info?.(
      `[natal] estado persistido no GitHub (${cleanOwner}/${cleanRepo}/${cleanPath})`
    );
  }

  return { load, save, close() {} };
}
