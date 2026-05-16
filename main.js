const obsidian = require("obsidian");
const fs = require("fs");
const http = require("http");
const https = require("https");
const path = require("path");
const { spawn } = require("child_process");
const { Modal, Notice, Plugin, PluginSettingTab, Setting, SuggestModal } = obsidian;

const DEFAULT_SETTINGS = {
  steamMediaFolder: "03 - Resources/Assets/Games/Steam",
  posterFolder: "03 - Resources/Assets/Posters/SteamGridDB",
  steamGridDbApiKey: "",
  ffmpegPath: "",
  defaultMediaGridColumns: 2,
};

module.exports = class VaultSteamSyncPlugin extends Plugin {
  async onload() {
    this.settings = await this.loadSettings();
    this.running = false;
    this.addSettingTab(new VaultSteamSyncSettingTab(this.app, this));

    this.addCommand({
      id: "sync-steam-store-media-for-note",
      name: "Sync Steam store media for note",
      callback: () => this.syncActiveGameNote(),
    });

    this.addCommand({
      id: "download-steam-trailer-at-cursor",
      name: "Download Steam trailer at cursor",
      editorCallback: (editor) => this.downloadTrailerAtCursor(editor),
    });
  }

  async syncActiveGameNote() {
    if (this.running) {
      new Notice("Steam sync is already running.");
      return;
    }

    this.running = true;
    try {
      const syncSteamGameArtwork = this.loadSyncEngine();
      const message = await syncSteamGameArtwork(this.createTemplaterCompatibilityApi());
      if (message) {
        new Notice(cleanNoticeText(message));
      }
    } catch (error) {
      console.error("Vault Steam Sync failed", error);
      new Notice(`Steam sync failed: ${error.message || error}`);
    } finally {
      this.running = false;
    }
  }

  loadSyncEngine() {
    return bundledSteamSyncEngine;
  }

  createTemplaterCompatibilityApi() {
    return {
      app: this.app,
      obsidian,
      vaultSteamSyncSettings: this.settings,
      system: {
        suggester: (labels, values, throwOnCancel, placeholder) => {
          return chooseFromSuggestModal(this.app, {
            labels,
            values,
            throwOnCancel,
            placeholder,
          });
        },
      },
    };
  }

  async downloadTrailerAtCursor(editor) {
    const file = this.app.workspace.getActiveFile();
    if (!file) {
      new Notice("Open a game note first.");
      return;
    }
    if (!editor || typeof editor.getCursor !== "function" || typeof editor.replaceRange !== "function") {
      new Notice("Open the note in editing mode and place the cursor where the trailer should go.");
      return;
    }
    if (!obsidian.requestUrl) {
      new Notice("Steam trailer download needs Obsidian's requestUrl API.");
      return;
    }

    const status = new SteamSyncStatusModal(this.app);
    try {
      status.addLog(`Active note: ${file.path}`);
      const frontmatter = (this.app.metadataCache.getFileCache(file) || {}).frontmatter || {};
      const title = String(frontmatter.title || file.basename).trim();
      status.addLog(`Using note title: ${title}`);
      let steamAppId = readSteamAppId(frontmatter);

      if (!steamAppId) {
        status.addLog("No Steam app id found in note metadata.");
        steamAppId = await findSteamAppIdByStoreSearch(obsidian.requestUrl, title, status);
      } else {
        status.addLog(`Found Steam app id in metadata: ${steamAppId}`);
      }
      if (!steamAppId) {
        status.openStatus();
        status.finishError("No Steam app id found for this note.");
        new Notice("No Steam app id found for this note.");
        return;
      }

      const store = await fetchSteamStoreTrailers(obsidian.requestUrl, steamAppId, status);
      if (!store || store.trailers.length === 0) {
        status.openStatus();
        status.finishError(`No Steam trailers found for app ${steamAppId}.`);
        new Notice(`No Steam trailers found for app ${steamAppId}.`);
        return;
      }
      status.addLog(`Showing picker with ${store.trailers.length} trailer candidate(s).`);

      const trailer = await chooseFromSuggestModal(this.app, {
        labels: store.trailers.map((item, index) => trailerLabel(item, index)),
        values: store.trailers,
        placeholder: "Choose Steam trailer to download",
      });
      if (!trailer) {
        new Notice("Steam trailer selection cancelled.");
        return;
      }
      status.addLog(`Selected: ${trailerLabel(trailer, trailer.index)}`);

      const confirmed = await confirmTrailerDownload(this.app, trailer);
      if (!confirmed) {
        new Notice("Steam trailer download cancelled.");
        return;
      }
      status.addLog("Download confirmed.");
      status.openStatus();

      const folder = obsidian.normalizePath(`${this.settings.steamMediaFolder}/${safeFileName(title)}`);
      status.setStatus(`Preparing folder: ${folder}`);
      await ensureFolder(this.app, folder);
      const extension = trailer.downloadKind === "stream" ? ".mp4" : extensionForUrl(trailer.url);
      const preferredPath = obsidian.normalizePath(`${folder}/trailer-${pad(trailer.index + 1)}-${safeFileName(trailer.name || "Steam Trailer")}${extension}`);
      status.addLog(`Target file: ${preferredPath}`);
      const localPath = trailer.downloadKind === "stream"
        ? await downloadStreamToVaultWithFfmpeg(this.app, trailer.url, preferredPath, status, this.settings)
        : await downloadBinaryToVault(this.app, trailer.url, preferredPath, status);
      const embed = `![[${localPath}]]`;

      status.setStatus("Embedding trailer at cursor");
      editor.replaceRange(`\n${embed}\n`, editor.getCursor());
      status.setStatus("Updating trailer metadata");
      await this.updateTrailerMetadata(file, {
        steamAppId,
        storeUrl: `https://store.steampowered.com/app/${steamAppId}/`,
        folder,
        localPath,
      });
      status.finishSuccess(`Downloaded and embedded ${localPath}`);
      new Notice(`Downloaded Steam trailer: ${trailer.name || "Trailer"}`);
    } catch (error) {
      console.error("Steam trailer download failed", error);
      status.openStatus();
      status.finishError(error);
      new Notice(`Steam trailer download failed: ${error.message || error}`);
    }
  }

  async updateTrailerMetadata(file, { steamAppId, storeUrl, folder, localPath }) {
    const link = `[[${localPath}]]`;
    await this.app.fileManager.processFrontMatter(file, (fm) => {
      if (!isPlainObject(fm.external_ids)) fm.external_ids = {};
      fm.external_ids.steam = normalizeIdValue(steamAppId);
      fm.steamId = normalizeIdValue(steamAppId);
      fm.steam_media = {
        ...(isPlainObject(fm.steam_media) ? fm.steam_media : {}),
        app_id: normalizeIdValue(steamAppId),
        store_url: storeUrl,
        local: {
          ...(isPlainObject(fm.steam_media && fm.steam_media.local) ? fm.steam_media.local : {}),
          folder,
        },
      };

      const local = fm.steam_media.local;
      const existing = Array.isArray(local.attached_trailers) ? local.attached_trailers : [];
      local.attached_trailers = dedupeStrings([...existing, link]);
      local.attached_trailers_count = local.attached_trailers.length;
      local.last_attached_trailer = link;
    });
  }

  async loadSettings() {
    return { ...DEFAULT_SETTINGS, ...((await this.loadData()) || {}) };
  }

  async saveSettings() {
    this.settings.defaultMediaGridColumns = clampNumber(this.settings.defaultMediaGridColumns, 1, 6, DEFAULT_SETTINGS.defaultMediaGridColumns);
    this.settings.steamMediaFolder = normalizeFolderSetting(this.settings.steamMediaFolder, DEFAULT_SETTINGS.steamMediaFolder);
    this.settings.posterFolder = normalizeFolderSetting(this.settings.posterFolder, DEFAULT_SETTINGS.posterFolder);
    this.settings.ffmpegPath = String(this.settings.ffmpegPath || "").trim();
    this.settings.steamGridDbApiKey = String(this.settings.steamGridDbApiKey || "").trim();
    await this.saveData(this.settings);
  }
};

class VaultSteamSyncSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.createEl("h2", { text: "Vault Steam Sync" });

    new Setting(containerEl)
      .setName("Steam media folder")
      .setDesc("Local folder for Steam store screenshots, About media, and manually attached trailers.")
      .addText((text) => text
        .setPlaceholder(DEFAULT_SETTINGS.steamMediaFolder)
        .setValue(this.plugin.settings.steamMediaFolder)
        .onChange(async (value) => {
          this.plugin.settings.steamMediaFolder = value;
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName("SteamGridDB poster folder")
      .setDesc("Local folder for posters selected during full Steam sync.")
      .addText((text) => text
        .setPlaceholder(DEFAULT_SETTINGS.posterFolder)
        .setValue(this.plugin.settings.posterFolder)
        .onChange(async (value) => {
          this.plugin.settings.posterFolder = value;
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName("SteamGridDB API key")
      .setDesc("Stored in this plugin's settings. Required for SteamGridDB poster sync.")
      .addText((text) => {
        text.inputEl.type = "password";
        text
          .setPlaceholder("Paste API key or leave blank")
          .setValue(this.plugin.settings.steamGridDbApiKey)
          .onChange(async (value) => {
            this.plugin.settings.steamGridDbApiKey = value;
            await this.plugin.saveSettings();
          });
      });

    new Setting(containerEl)
      .setName("ffmpeg path")
      .setDesc("Optional full path. If blank, the plugin tries common macOS/Linux/Windows locations and PATH.")
      .addText((text) => text
        .setPlaceholder("/opt/homebrew/bin/ffmpeg")
        .setValue(this.plugin.settings.ffmpegPath)
        .onChange(async (value) => {
          this.plugin.settings.ffmpegPath = value;
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName("Default media grid columns")
      .setDesc("Written when a note does not already have steam_media_grid_columns or media_grid_columns.")
      .addText((text) => text
        .setPlaceholder(String(DEFAULT_SETTINGS.defaultMediaGridColumns))
        .setValue(String(this.plugin.settings.defaultMediaGridColumns))
        .onChange(async (value) => {
          this.plugin.settings.defaultMediaGridColumns = Number.parseInt(value, 10);
          await this.plugin.saveSettings();
        }));
  }
}

class SteamSyncSuggestModal extends SuggestModal {
  constructor(app, options, resolve, reject) {
    super(app);
    this.options = options;
    this.resolve = resolve;
    this.reject = reject;
    this.chosen = false;
    this.resolved = false;
    this.cancelTimer = null;
    this.setPlaceholder(options.placeholder || "Choose an option");
  }

  getSuggestions(query) {
    const search = String(query || "").toLowerCase();
    return this.options.items.filter((item) => item.label.toLowerCase().includes(search));
  }

  renderSuggestion(item, element) {
    element.createEl("div", { text: item.label });
  }

  onChooseSuggestion(item) {
    this.finish(item.value);
  }

  onClose() {
    super.onClose();
    if (this.chosen || this.resolved) return;

    this.cancelTimer = setTimeout(() => {
      if (this.chosen || this.resolved) return;
      if (this.options.throwOnCancel) {
        this.finish(new Error("Selection cancelled."), true);
      } else {
        this.finish(null);
      }
    }, 100);
  }

  finish(value, reject = false) {
    if (this.resolved) return;
    this.chosen = !reject && value !== null;
    this.resolved = true;
    if (this.cancelTimer) {
      clearTimeout(this.cancelTimer);
      this.cancelTimer = null;
    }
    if (reject) {
      this.reject(value);
    } else {
      this.resolve(value);
    }
  }
}

class SteamSyncConfirmModal extends Modal {
  constructor(app, trailer, resolve) {
    super(app);
    this.trailer = trailer;
    this.resolve = resolve;
    this.resolved = false;
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h2", { text: "Download Steam trailer?" });
    contentEl.createEl("p", { text: trailerLabel(this.trailer, this.trailer.index) });
    const detail = this.trailer.downloadKind === "stream"
      ? "This is the Steam gallery trailer stream. It will be saved as a local MP4 using ffmpeg if available."
      : "This direct video file will be downloaded into this vault and embedded at the cursor.";
    contentEl.createEl("p", { text: detail });

    const buttonRow = contentEl.createDiv({ cls: "modal-button-container" });
    buttonRow.createEl("button", { text: "Cancel" }, (button) => {
      button.addEventListener("click", () => {
        this.finish(false);
      });
    });
    const downloadButton = buttonRow.createEl("button", { text: "Download" });
    downloadButton.addClass("mod-cta");
    downloadButton.addEventListener("click", () => {
      this.finish(true);
    });
  }

  onClose() {
    super.onClose();
    if (!this.resolved) this.finish(false);
  }

  finish(value) {
    if (this.resolved) return;
    this.resolved = true;
    this.resolve(value);
    this.close();
  }
}

class SteamSyncStatusModal extends Modal {
  constructor(app) {
    super(app);
    this.lines = [];
    this.status = "Starting";
    this.progress = "";
    this.opened = false;
    this.finished = false;
  }

  onOpen() {
    this.opened = true;
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h2", { text: "Steam trailer status" });
    this.statusEl = contentEl.createEl("div", { text: this.status });
    this.statusEl.addClass("setting-item-description");
    this.progressEl = contentEl.createEl("div", { text: this.progress });
    this.progressEl.addClass("setting-item-description");
    this.logEl = contentEl.createEl("pre");
    Object.assign(this.logEl.style, {
      maxHeight: "320px",
      overflow: "auto",
      whiteSpace: "pre-wrap",
      padding: "12px",
      borderRadius: "8px",
      background: "var(--background-secondary)",
    });

    const buttonRow = contentEl.createDiv({ cls: "modal-button-container" });
    buttonRow.createEl("button", { text: "Close" }, (button) => {
      button.addEventListener("click", () => this.close());
    });
    this.render();
  }

  openStatus() {
    if (!this.opened) this.open();
    this.render();
  }

  setStatus(message) {
    this.status = String(message || "");
    this.addLog(this.status);
    this.render();
  }

  setProgress(message) {
    this.progress = String(message || "");
    this.render();
  }

  addLog(message) {
    const text = String(message || "").trim();
    if (!text) return;
    const stamped = `${new Date().toLocaleTimeString()} ${text}`;
    this.lines.push(stamped);
    console.info(`[Vault Steam Sync] ${text}`);
    this.render();
  }

  finishSuccess(message) {
    this.finished = true;
    this.status = "Done";
    this.progress = "";
    this.addLog(message || "Done.");
    this.render();
  }

  finishError(error) {
    this.finished = true;
    const message = error && error.message ? error.message : String(error || "Unknown error");
    this.status = "Failed";
    this.progress = "";
    this.addLog(`ERROR: ${message}`);
    this.render();
  }

  render() {
    if (!this.opened) return;
    if (this.statusEl) this.statusEl.textContent = this.status;
    if (this.progressEl) this.progressEl.textContent = this.progress || "";
    if (this.logEl) {
      this.logEl.textContent = this.lines.slice(-160).join("\n");
      this.logEl.scrollTop = this.logEl.scrollHeight;
    }
  }
}

function chooseFromSuggestModal(app, options) {
  return new Promise((resolve, reject) => {
    const labels = Array.isArray(options.labels) ? options.labels : [];
    const values = Array.isArray(options.values) ? options.values : labels;
    const items = labels.map((label, index) => ({
      label: String(label || ""),
      value: values[index],
    }));

    new SteamSyncSuggestModal(app, {
      items,
      throwOnCancel: Boolean(options.throwOnCancel),
      placeholder: options.placeholder,
    }, resolve, reject).open();
  });
}

function confirmTrailerDownload(app, trailer) {
  return new Promise((resolve) => {
    new SteamSyncConfirmModal(app, trailer, resolve).open();
  });
}

function cleanNoticeText(message) {
  return String(message || "")
    .replace(/>\s*\[!warning\]\s*/gi, "")
    .replace(/[#*_`>\[\]\n]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function readSteamAppId(frontmatter) {
  const candidates = [
    frontmatter.steamId,
    frontmatter.steam_id,
    frontmatter.steam_app_id,
    frontmatter.external_ids && frontmatter.external_ids.steam,
    frontmatter.external_ids && frontmatter.external_ids.steam_app_id,
    frontmatter.steam_media && frontmatter.steam_media.app_id,
  ];
  const value = candidates.find((candidate) => candidate !== undefined && candidate !== null && String(candidate).trim() !== "");
  return value === undefined ? "" : String(value).trim();
}

async function fetchSteamStoreTrailers(requestUrl, steamAppId, status) {
  const url = `https://store.steampowered.com/api/appdetails?appids=${encodeURIComponent(steamAppId)}&l=en&cc=us`;
  status.addLog(`GET Steam appdetails for app ${steamAppId}.`);
  const response = await requestUrl({ url, method: "GET" });
  const payload = response.json || JSON.parse(response.text);
  const appPayload = payload[String(steamAppId)];
  if (!appPayload || !appPayload.success || !appPayload.data) {
    status.addLog(`Steam appdetails did not return data for app ${steamAppId}.`);
    return null;
  }

  const movies = Array.isArray(appPayload.data.movies) ? appPayload.data.movies : [];
  const trailers = [];
  status.addLog(`Steam appdetails returned ${movies.length} gallery movie(s).`);

  movies.forEach((movie, index) => {
    const mp4 = normalizeRemoteUrl((movie.mp4 && (movie.mp4.max || movie.mp4[480])) || "");
    const webm = normalizeRemoteUrl((movie.webm && (movie.webm.max || movie.webm[480])) || "");
    const hls = normalizeRemoteUrl(movie.hls_h264 || "");
    const dash = normalizeRemoteUrl(movie.dash_h264 || movie.dash_av1 || "");
    const stream = hls || dash;

    if (mp4 || webm) {
      status.addLog(`Gallery candidate ${index + 1}: ${movie.name || "Trailer"} direct ${mp4 ? "MP4" : "WebM"}.`);
      trailers.push({
        index,
        source: "Steam gallery",
        name: movie.name || `Trailer ${index + 1}`,
        url: mp4 || webm,
        mime: mp4 ? "video/mp4" : "video/webm",
        downloadKind: "direct",
      });
    } else if (stream) {
      status.addLog(`Gallery candidate ${index + 1}: ${movie.name || "Trailer"} ${hls ? "HLS" : "DASH"} stream, requires ffmpeg.`);
      trailers.push({
        index,
        source: "Steam gallery",
        name: movie.name || `Trailer ${index + 1}`,
        url: stream,
        mime: hls ? "application/vnd.apple.mpegurl" : "application/dash+xml",
        downloadKind: "stream",
        streamType: hls ? "HLS" : "DASH",
      });
    } else {
      status.addLog(`Gallery movie ${index + 1} has no direct or stream URL.`);
    }
  });

  const aboutVideoUrls = uniqueUrls([
    ...extractPreferredVideoUrlsFromHtml(appPayload.data.about_the_game || ""),
    ...extractPreferredVideoUrlsFromHtml(appPayload.data.detailed_description || ""),
  ]);
  status.addLog(`Steam About/Detailed Description direct videos found: ${aboutVideoUrls.length}.`);

  aboutVideoUrls.forEach((url, index) => {
    status.addLog(`About candidate ${index + 1}: ${extensionForUrl(url).replace(".", "").toUpperCase()} ${shortUrl(url)}.`);
    trailers.push({
      index: movies.length + index,
      source: "About video",
      name: `About video ${index + 1}`,
      url,
      mime: extensionForUrl(url) === ".webm" ? "video/webm" : "video/mp4",
      downloadKind: "direct",
    });
  });

  const deduped = dedupeTrailers(trailers);
  status.addLog(`Downloadable/attachable trailer candidates after dedupe: ${deduped.length}.`);
  return { trailers: deduped };
}

async function findSteamAppIdByStoreSearch(requestUrl, title, status) {
  const queries = steamSearchTitleVariants(title);
  for (const query of queries) {
    try {
      status.addLog(`GET Steam store search for "${query}".`);
      const response = await requestUrl({
        url: `https://store.steampowered.com/api/storesearch/?term=${encodeURIComponent(query)}&l=en&cc=us`,
        method: "GET",
      });
      const payload = response.json || JSON.parse(response.text);
      const items = Array.isArray(payload.items) ? payload.items : [];
      status.addLog(`Steam store search "${query}" returned ${items.length} item(s).`);
      const candidate = bestSteamSearchResult(items, title, query);
      if (candidate && candidate.id) {
        status.addLog(`Selected search result: ${candidate.name || "Unknown"} (${candidate.id}).`);
        return String(candidate.id);
      }
      status.addLog(`No strong Steam store match for "${query}".`);
    } catch (error) {
      status.addLog(`Steam store search failed for "${query}": ${error.message || error}`);
      continue;
    }
  }
  return "";
}

async function downloadBinaryToVault(app, url, localPath, status) {
  status.setStatus("Downloading direct video file");
  status.addLog(`GET direct video: ${shortUrl(url)}.`);
  const response = await downloadRemoteBinary(url, status);
  const buffer = response.arrayBuffer;
  if (!buffer || buffer.byteLength === 0) {
    throw new Error(`Empty download response for ${url}`);
  }

  const contentType = getHeader(response.headers, "content-type");
  if (contentType && !String(contentType).toLowerCase().startsWith("video/")) {
    throw new Error(`Unexpected content type ${contentType}`);
  }

  const extension = extensionForMime(contentType) || extensionForBuffer(buffer) || extensionForUrl(url);
  const finalPath = replaceExtension(localPath, extension);
  status.setStatus(`Saving ${humanBytes(buffer.byteLength)} to vault`);
  await app.vault.adapter.writeBinary(finalPath, buffer);
  status.addLog(`Saved direct video to ${finalPath}.`);
  return finalPath;
}

async function downloadStreamToVaultWithFfmpeg(app, url, localPath, status, settings = {}) {
  status.setStatus("Downloading Steam gallery stream with ffmpeg");
  status.addLog(`Stream URL: ${shortUrl(url)}.`);
  const fullPath = vaultAbsolutePath(app, localPath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });

  const args = [
    "-y",
    "-hide_banner",
    "-nostats",
    "-loglevel",
    "error",
    "-protocol_whitelist",
    "file,http,https,tcp,tls,crypto",
    "-i",
    url,
    "-c",
    "copy",
    "-movflags",
    "+faststart",
    "-progress",
    "pipe:2",
    fullPath,
  ];

  const errors = [];
  for (const candidate of ffmpegCandidates(settings)) {
    if (candidate !== "ffmpeg" && !fs.existsSync(candidate)) continue;
    try {
      if (fs.existsSync(fullPath)) fs.unlinkSync(fullPath);
      status.addLog(`Trying ffmpeg binary: ${candidate}.`);
      await spawnFfmpeg(candidate, args, status);
      const stats = fs.statSync(fullPath);
      if (stats.size <= 0) throw new Error("ffmpeg created an empty file");
      status.addLog(`ffmpeg saved ${humanBytes(stats.size)} to ${localPath}.`);
      return localPath;
    } catch (error) {
      errors.push(`${candidate}: ${error.message || error}`);
      status.addLog(`ffmpeg failed with ${candidate}: ${error.message || error}`);
    }
  }

  try {
    if (fs.existsSync(fullPath)) fs.unlinkSync(fullPath);
  } catch (error) {
    status.addLog(`Could not remove partial file: ${error.message || error}`);
  }
  throw new Error(`This Steam gallery trailer is stream-only and needs ffmpeg to save locally. Tried: ${errors.join("; ") || "no ffmpeg binary found"}`);
}

async function ensureFolder(app, folder) {
  const parts = obsidian.normalizePath(folder).split("/");
  let current = "";
  for (const part of parts) {
    current = current ? `${current}/${part}` : part;
    if (!(await app.vault.adapter.exists(current))) {
      await app.vault.createFolder(current);
    }
  }
}

function vaultAbsolutePath(app, localPath) {
  const adapter = app.vault.adapter;
  if (adapter && typeof adapter.getFullPath === "function") {
    return adapter.getFullPath(localPath);
  }
  if (adapter && typeof adapter.getBasePath === "function") {
    return path.join(adapter.getBasePath(), localPath);
  }
  throw new Error("Stream trailer downloads require Obsidian desktop's local file adapter.");
}

function downloadRemoteBinary(url, status, redirectCount = 0) {
  return new Promise((resolve, reject) => {
    if (redirectCount > 5) {
      reject(new Error("Too many redirects while downloading direct video."));
      return;
    }

    let parsed;
    try {
      parsed = new URL(normalizeRemoteUrl(url));
    } catch (error) {
      reject(new Error(`Invalid video URL: ${url}`));
      return;
    }

    const client = parsed.protocol === "http:" ? http : https;
    const request = client.get(parsed, {
      headers: {
        Accept: "video/mp4,video/webm,*/*",
        "User-Agent": "Mozilla/5.0",
      },
    }, (response) => {
      const location = response.headers.location;
      if ([301, 302, 303, 307, 308].includes(response.statusCode) && location) {
        const nextUrl = new URL(location, parsed).toString();
        status.addLog(`Redirect ${response.statusCode} to ${shortUrl(nextUrl)}.`);
        response.resume();
        downloadRemoteBinary(nextUrl, status, redirectCount + 1).then(resolve, reject);
        return;
      }

      if (response.statusCode < 200 || response.statusCode >= 300) {
        response.resume();
        reject(new Error(`Direct video request failed with HTTP ${response.statusCode}.`));
        return;
      }

      const total = Number(response.headers["content-length"] || 0);
      const chunks = [];
      let received = 0;
      let lastUpdate = 0;
      status.addLog(`Direct video response: HTTP ${response.statusCode}, ${response.headers["content-type"] || "unknown content type"}, ${total ? humanBytes(total) : "unknown size"}.`);

      response.on("data", (chunk) => {
        chunks.push(chunk);
        received += chunk.length;
        const now = Date.now();
        if (now - lastUpdate > 400) {
          lastUpdate = now;
          const percent = total ? ` (${Math.round((received / total) * 100)}%)` : "";
          status.setProgress(`Downloaded ${humanBytes(received)}${total ? ` of ${humanBytes(total)}` : ""}${percent}`);
        }
      });
      response.on("end", () => {
        const body = Buffer.concat(chunks);
        status.setProgress(`Downloaded ${humanBytes(body.length)}${total ? ` of ${humanBytes(total)}` : ""}`);
        resolve({
          arrayBuffer: bufferToArrayBuffer(body),
          headers: response.headers,
        });
      });
      response.on("error", reject);
    });
    request.setTimeout(15 * 60 * 1000, () => {
      request.destroy(new Error("Direct video download timed out."));
    });
    request.on("error", reject);
  });
}

function spawnFfmpeg(command, args, status) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    const diagnostics = [];
    const progressState = {};
    let stdout = "";
    let stderr = "";
    let lastProgressUpdate = 0;

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
      const lines = stderr.split(/\r?\n/);
      stderr = lines.pop() || "";
      lines.forEach((line) => {
        const text = line.trim();
        if (!text) return;
        const parsed = parseFfmpegProgressLine(text, progressState);
        if (parsed) {
          const now = Date.now();
          if (now - lastProgressUpdate > 400 || parsed.done) {
            lastProgressUpdate = now;
            status.setProgress(parsed.message);
          }
        } else {
          diagnostics.push(text);
          if (diagnostics.length > 20) diagnostics.shift();
          status.addLog(`ffmpeg: ${text}`);
        }
      });
    });
    child.on("error", (error) => {
      reject(error);
    });
    child.on("close", (code) => {
      if (code === 0) {
        status.setProgress("ffmpeg complete.");
        resolve();
        return;
      }
      const detail = diagnostics.length ? diagnostics.join("; ") : stdout.trim();
      reject(new Error(`ffmpeg exited with code ${code}${detail ? `: ${detail}` : ""}`));
    });
  });
}

function ffmpegCandidates(settings = {}) {
  return dedupeStrings([
    settings.ffmpegPath,
    "/opt/homebrew/bin/ffmpeg",
    "/usr/local/bin/ffmpeg",
    "/usr/bin/ffmpeg",
    "ffmpeg",
    "C:\\ffmpeg\\bin\\ffmpeg.exe",
  ]);
}

function normalizeFolderSetting(value, fallback) {
  return obsidian.normalizePath(String(value || fallback || "").trim()).replace(/\/+$/g, "") || fallback;
}

function normalizePathSetting(value, fallback) {
  return obsidian.normalizePath(String(value || fallback || "").trim()) || fallback;
}

function clampNumber(value, min, max, fallback) {
  const number = Number.parseInt(String(value), 10);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, number));
}

function parseFfmpegProgressLine(line, state) {
  const match = String(line || "").match(/^([a-zA-Z0-9_]+)=(.*)$/);
  if (!match) return null;

  const key = match[1];
  const value = match[2];
  if (key === "out_time_ms" || key === "out_time_us") {
    const seconds = Number(value) / 1000000;
    if (Number.isFinite(seconds)) state.time = formatDuration(seconds);
  } else if (key === "out_time") {
    state.time = value;
  } else if (key === "bitrate") {
    state.bitrate = value;
  } else if (key === "total_size") {
    const bytes = Number(value);
    if (Number.isFinite(bytes) && bytes > 0) state.size = humanBytes(bytes);
  } else if (key === "speed") {
    state.speed = value;
  } else if (key === "progress") {
    state.done = value === "end";
  } else {
    return { message: `ffmpeg ${key}: ${value}` };
  }

  if (state.done) return { done: true, message: "ffmpeg complete." };
  return {
    message: [
      state.time ? `Media time ${state.time}` : "",
      state.size ? `saved ${state.size}` : "",
      state.bitrate ? `bitrate ${state.bitrate}` : "",
      state.speed ? `speed ${state.speed}` : "",
    ].filter(Boolean).join(" | ") || `ffmpeg ${key}: ${value}`,
  };
}

function bufferToArrayBuffer(buffer) {
  return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
}

function humanBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value < 1024) return `${value} B`;
  const units = ["KB", "MB", "GB"];
  let size = value / 1024;
  let unitIndex = 0;
  while (size >= 1024 && unitIndex < units.length - 1) {
    size /= 1024;
    unitIndex += 1;
  }
  return `${size.toFixed(size >= 100 ? 0 : size >= 10 ? 1 : 2)} ${units[unitIndex]}`;
}

function formatDuration(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, "0")}:${String(secs).padStart(2, "0")}`
    : `${minutes}:${String(secs).padStart(2, "0")}`;
}

function trailerLabel(trailer, index) {
  const type = trailer.downloadKind === "stream"
    ? `${trailer.streamType || "stream"} via ffmpeg`
    : extensionForUrl(trailer.url).replace(".", "").toUpperCase();
  const source = trailer.source ? `${trailer.source}: ` : "";
  return `${index + 1}. ${source}${trailer.name || "Trailer"}${type ? ` (${type})` : ""}`;
}

function extractPreferredVideoUrlsFromHtml(html) {
  const source = String(html || "");
  const urls = [];
  const videoRegex = /<video[\s\S]*?<\/video>/gi;
  let match;

  while ((match = videoRegex.exec(source))) {
    const preferred = preferredVideoUrl(extractVideoUrlsFromText(match[0]));
    if (preferred) urls.push(preferred);
  }

  if (urls.length === 0) {
    return extractVideoUrlsFromText(source);
  }

  return uniqueUrls(urls);
}

function extractVideoUrlsFromText(text) {
  const urls = [];
  const source = String(text || "").replace(/\\\//g, "/").replace(/&amp;/g, "&");
  const attrRegex = /\b(?:src|data-src|href)=["']([^"']+\.(?:mp4|webm)(?:\?[^"']*)?)["']/gi;
  const urlRegex = /https?:\/\/[^"'\\\s<>]+\.(?:mp4|webm)(?:\?[^"'\\\s<>]*)?/gi;
  let match;

  while ((match = attrRegex.exec(source))) {
    urls.push(normalizeRemoteUrl(match[1]));
  }
  while ((match = urlRegex.exec(source))) {
    urls.push(normalizeRemoteUrl(match[0]));
  }

  return uniqueUrls(urls);
}

function preferredVideoUrl(urls) {
  const candidates = uniqueUrls(Array.isArray(urls) ? urls : []);
  return candidates.find((url) => hasPathExtension(url, "webm")) ||
    candidates.find((url) => hasPathExtension(url, "mp4")) ||
    candidates[0] ||
    "";
}

function hasPathExtension(url, extension) {
  try {
    return new URL(normalizeRemoteUrl(url)).pathname.toLowerCase().endsWith(`.${extension}`);
  } catch (error) {
    return new RegExp(`\\.${escapeRegExp(extension)}(?:\\?|$)`, "i").test(String(url));
  }
}

function dedupeTrailers(trailers) {
  const seen = new Set();
  return trailers.filter((trailer) => {
    const key = mediaUrlKey(trailer.url);
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function steamSearchTitleVariants(title) {
  const raw = String(title || "").trim();
  const variants = [
    raw,
    raw.replace(/\([^)]*\)/g, " "),
    raw.replace(/\[[^\]]*\]/g, " "),
  ];
  const separatorMatch = raw.match(/^(.+?)\s*[:\-–—]\s+(.+)$/);
  if (separatorMatch) {
    variants.push(separatorMatch[1]);
    variants.push(`${separatorMatch[1]} ${separatorMatch[2]}`);
  }
  variants.push(raw.replace(/\b(hawk\s+ops|open\s+beta|closed\s+beta|alpha|beta|demo|playtest|test)\b/gi, " "));
  return dedupeStrings(
    variants
      .map((value) => value.replace(/[™®]/g, " ").replace(/\s*[:\-–—]\s*$/g, " ").replace(/\s+/g, " ").trim())
      .filter((value) => value.length >= 3)
  );
}

function bestSteamSearchResult(items, originalTitle, query) {
  const scored = items
    .filter((item) => item && item.id && item.type === "app")
    .map((item, index) => ({
      item,
      score: steamSearchScore(item.name || "", originalTitle, query, index),
    }))
    .filter((entry) => entry.score >= 50)
    .sort((left, right) => right.score - left.score);
  return scored.length > 0 ? scored[0].item : null;
}

function steamSearchScore(candidateTitle, originalTitle, query, index) {
  const candidate = normalizeTitleForMatch(candidateTitle);
  const original = normalizeTitleForMatch(originalTitle);
  const search = normalizeTitleForMatch(query);
  if (!candidate || !search) return 0;

  let score = 0;
  if (candidate === original) score += 120;
  if (candidate === search) score += 110;
  if (original && (candidate.includes(original) || original.includes(candidate))) score += 55;
  if (search && (candidate.includes(search) || search.includes(candidate))) score += 70;
  score += tokenJaccard(candidate, original) * 45;
  score += tokenJaccard(candidate, search) * 60;
  score += Math.max(0, 20 - index);
  return score;
}

function normalizeTitleForMatch(title) {
  return String(title || "")
    .toLowerCase()
    .replace(/[™®:._-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function tokenJaccard(left, right) {
  const leftTokens = new Set(String(left || "").split(/\s+/).filter((token) => token.length > 2));
  const rightTokens = new Set(String(right || "").split(/\s+/).filter((token) => token.length > 2));
  if (leftTokens.size === 0 || rightTokens.size === 0) return 0;

  let intersection = 0;
  leftTokens.forEach((token) => {
    if (rightTokens.has(token)) intersection += 1;
  });
  const union = new Set([...leftTokens, ...rightTokens]).size;
  return union === 0 ? 0 : intersection / union;
}

function normalizeRemoteUrl(url) {
  if (!url) return "";
  let normalized = String(url)
    .trim()
    .replace(/\\u0026/gi, "&")
    .replace(/\\u002f/gi, "/")
    .replace(/\\\//g, "/")
    .replace(/&amp;/g, "&");
  if (normalized.startsWith("//")) normalized = `https:${normalized}`;
  return normalized;
}

function uniqueUrls(urls) {
  const seen = new Set();
  return urls
    .map(normalizeRemoteUrl)
    .filter(Boolean)
    .filter((url) => {
      const key = mediaUrlKey(url);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

function mediaUrlKey(url) {
  try {
    const parsed = new URL(normalizeRemoteUrl(url));
    return `${parsed.hostname}${parsed.pathname}`.toLowerCase();
  } catch (error) {
    return String(url || "").split(/[?#]/)[0].toLowerCase();
  }
}

function shortUrl(url) {
  try {
    const parsed = new URL(normalizeRemoteUrl(url));
    const pathParts = parsed.pathname.split("/").filter(Boolean);
    const tail = pathParts.slice(-2).join("/");
    return `${parsed.hostname}/${tail}${parsed.search ? "..." : ""}`;
  } catch (error) {
    const text = String(url || "");
    return text.length > 90 ? `${text.slice(0, 87)}...` : text;
  }
}

function extensionForUrl(url) {
  try {
    const extension = new URL(normalizeRemoteUrl(url)).pathname.match(/\.(mp4|webm)$/i);
    return extension ? `.${extension[1].toLowerCase()}` : ".mp4";
  } catch (error) {
    return /\.webm(?:\?|$)/i.test(String(url)) ? ".webm" : ".mp4";
  }
}

function extensionForMime(contentType) {
  const mime = String(contentType || "").split(";")[0].trim().toLowerCase();
  if (mime === "video/webm") return ".webm";
  if (mime === "video/mp4") return ".mp4";
  return "";
}

function extensionForBuffer(buffer) {
  const bytes = new Uint8Array(buffer.slice(0, Math.min(buffer.byteLength, 32)));
  const ascii = Array.from(bytes).map((byte) => String.fromCharCode(byte)).join("");
  if (ascii.slice(4, 8) === "ftyp") return ".mp4";
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) return ".webm";
  return "";
}

function getHeader(headers, name) {
  if (!headers) return "";
  const target = String(name).toLowerCase();
  if (typeof headers.get === "function") return headers.get(name) || headers.get(target) || "";
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === target) return headers[key];
  }
  return "";
}

function replaceExtension(path, extension) {
  const safeExtension = extension && extension.startsWith(".") ? extension : ".mp4";
  return String(path).replace(/\.(mp4|webm|bin)$/i, safeExtension);
}

function safeFileName(value) {
  return String(value || "Untitled")
    .replace(/[\\/:*?"<>|#^[\]]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120) || "Untitled";
}

function normalizeIdValue(value) {
  const text = String(value).trim();
  const number = Number(text);
  return Number.isNaN(number) ? text : number;
}

function dedupeStrings(values) {
  const seen = new Set();
  const result = [];
  for (const value of values) {
    const text = String(value || "").trim();
    const key = text.toLowerCase();
    if (!text || seen.has(key)) continue;
    seen.add(key);
    result.push(text);
  }
  return result;
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function pad(number) {
  return String(number).padStart(2, "0");
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const bundledSteamSyncEngine = (() => {
const SGDB_BASE_URL = "https://www.steamgriddb.com/api/v2";
const DEFAULT_SETTINGS = {
  steamMediaFolder: "03 - Resources/Assets/Games/Steam",
  posterFolder: "03 - Resources/Assets/Posters/SteamGridDB",
  steamGridDbApiKey: "",
  defaultMediaGridColumns: 2,
};

const exported = async (tp) => {
  const obsidian = getObsidianApi();
  const settings = getEngineSettings(tp);
  const app = tp.app || globalThis.app;
  const requestUrl = obsidian.requestUrl || (tp.obsidian && tp.obsidian.requestUrl) || globalThis.requestUrl;
  const Notice = obsidian.Notice || (tp.obsidian && tp.obsidian.Notice) || globalThis.Notice || function Notice(message) { console.log(message); };
  const normalizePath = obsidian.normalizePath || ((path) => path.replace(/\\/g, "/").replace(/\/+/g, "/"));

  if (!app || !requestUrl) {
    new Notice("Steam sync needs Obsidian's app and requestUrl APIs.");
    return "\n> [!warning] Steam sync could not start because Templater did not expose Obsidian app/request APIs. Reload Obsidian and try again.\n";
  }

  new Notice("Steam sync started.");

  const file = app.workspace.getActiveFile();
  if (!file) {
    new Notice("Open a game note before running Steam sync.");
    return "\n> [!warning] Open a game note before running Steam sync.\n";
  }
  const editor = getActiveMarkdownEditor(app, obsidian, file);
  const insertCursor = editor && typeof editor.getCursor === "function" ? editor.getCursor() : null;
  const originalContent = await app.vault.read(file);
  const hadSteamStoreSection = hasTopLevelSection(originalContent, "## Steam Store");

  const cache = app.metadataCache.getFileCache(file) || {};
  const frontmatter = cache.frontmatter || {};
  const title = String(frontmatter.title || file.basename).trim();
  let steamAppId = readSteamAppId(frontmatter);
  let steamGridDbGameId = readSteamGridDbGameId(frontmatter);
  const mediaGridColumns = readMediaGridColumns(frontmatter, settings);
  const preservedSteamFields = readPreservedSteamFields(frontmatter, steamAppId);
  const preservedExternalIds = isPlainObject(frontmatter.external_ids) ? { ...frontmatter.external_ids } : {};
  const apiKey = await readSteamGridDbApiKey(app, settings);

  let sgdbResult = {};
  if (apiKey) {
    sgdbResult = await syncSteamGridDbPoster({
      app,
      obsidian,
      requestUrl,
      tp,
      normalizePath,
      title,
      steamAppId,
      steamGridDbGameId,
      apiKey,
      Notice,
      settings,
    });
  } else {
    new Notice("No SteamGridDB API key found; skipping SteamGridDB poster download.");
  }

  if (sgdbResult.gameId) {
    steamGridDbGameId = sgdbResult.gameId;
  }

  if (sgdbResult.steamAppId) {
    const selectedSteamAppId = String(sgdbResult.steamAppId);
    if (steamAppId && !idsMatch(steamAppId, selectedSteamAppId)) {
      new Notice(`Using Steam app id ${selectedSteamAppId} from selected SteamGridDB game instead of existing ${steamAppId}.`);
    } else if (!steamAppId) {
      new Notice(`Added Steam app id from selected SteamGridDB game: ${selectedSteamAppId}`);
    }
    steamAppId = selectedSteamAppId;
  }

  if (!steamAppId) {
    const searchedSteamAppId = await findSteamAppIdByStoreSearch(requestUrl, title);
    if (searchedSteamAppId) {
      steamAppId = String(searchedSteamAppId);
      new Notice(`Found Steam app id from Steam search: ${steamAppId}`);
    }
  }

  let steamStore = null;
  let downloadedSteamImages = { frontmatter: {}, byUrl: {} };
  if (steamAppId) {
    steamStore = await fetchSteamStoreData(requestUrl, steamAppId);
    if (steamStore) {
      try {
        downloadedSteamImages = await downloadSteamStoreImages({
          app,
          requestUrl,
          normalizePath,
          title,
          store: steamStore,
          settings,
        });
      } catch (error) {
        new Notice(`Steam media download failed, but About text will still be imported: ${error.message || error}`);
      }
    } else {
      new Notice(`Steam store data not found for app id ${steamAppId}.`);
    }
  } else {
    new Notice("No Steam app id found; skipping Steam store About This Game sync.");
  }

  if (!sgdbResult.localPosterPath && !steamStore) {
    new Notice("Nothing synced. Add a Steam app id, a SteamGridDB API key, or both.");
    return "\n> [!warning] Nothing synced. Add a Steam app id, a SteamGridDB API key, or both.\n";
  }

  let cursorInsertMarker = "";
  if (steamStore && !hadSteamStoreSection && isSafeCursorForBody(originalContent, insertCursor)) {
    cursorInsertMarker = createSteamSyncMarker();
    const markerInserted = await insertMarkerAtCursor(app, file, insertCursor, cursorInsertMarker);
    if (!markerInserted) {
      cursorInsertMarker = "";
    }
  }

  await app.fileManager.processFrontMatter(file, (fm) => {
    normalizeJsonStringMetadata(fm);
    fm.updated = todayIso();

    fm.external_ids = {
      ...preservedExternalIds,
      ...(isPlainObject(fm.external_ids) ? fm.external_ids : {}),
    };

    restorePreservedSteamFields(fm, preservedSteamFields);
    if (steamAppId) {
      writeSteamAppIdFields(fm, normalizeIdValue(steamAppId));
    }
    if (fm.steam_media_grid_columns === undefined || fm.steam_media_grid_columns === null || String(fm.steam_media_grid_columns).trim() === "") {
      fm.steam_media_grid_columns = mediaGridColumns;
    }

    if (sgdbResult.localPosterPath) {
      fm.poster = `[[${sgdbResult.localPosterPath}]]`;
      fm.poster_source = "steamgriddb";
      fm.artwork_source = "steamgriddb";
      fm.external_ids.steamgriddb = sgdbResult.gameId;
      fm.steamgriddb_media = {
        ...(isPlainObject(fm.steamgriddb_media) ? fm.steamgriddb_media : {}),
        game_id: sgdbResult.gameId,
        portrait: `[[${sgdbResult.localPosterPath}]]`,
        portrait_remote: sgdbResult.remotePosterUrl || "",
        portrait_width: sgdbResult.width || "",
        portrait_height: sgdbResult.height || "",
        portrait_mime: sgdbResult.mime || "",
        hero: sgdbResult.hero ? sgdbResult.hero.url : "",
        logo: sgdbResult.logo ? sgdbResult.logo.url : "",
        icon: sgdbResult.icon ? sgdbResult.icon.url : "",
      };
    }

    if (steamStore) {
      const existingSteamMedia = isPlainObject(fm.steam_media) ? fm.steam_media : {};
      fm.steam_media = {
        ...existingSteamMedia,
        app_id: steamStore.app_id,
        store_url: steamStore.store_url,
        local: {
          ...(isPlainObject(existingSteamMedia.local) ? existingSteamMedia.local : {}),
          ...compactLocalMedia(downloadedSteamImages.frontmatter),
        },
      };
    }
  });

  const steamSectionBody = steamStore
    ? buildSteamStoreSection(steamStore, downloadedSteamImages.byUrl, downloadedSteamImages.frontmatter, { mediaGridColumns })
    : "";

  if (steamSectionBody) {
    const replacedExistingSection = await replaceTopLevelSectionIfExists(app, file, "## Steam Store", steamSectionBody);
    if (!replacedExistingSection) {
      const formattedSection = formatSteamStoreSection(steamSectionBody);
      const insertedAtMarker = cursorInsertMarker
        ? await replaceMarkerWithText(app, file, cursorInsertMarker, formattedSection)
        : false;
      if (!insertedAtMarker) {
        await upsertTopLevelSection(app, file, "## Steam Store", steamSectionBody);
      }
    }
  }

  const messageParts = [];
  if (sgdbResult.localPosterPath) messageParts.push("SteamGridDB poster");
  if (steamStore) messageParts.push("Steam About/media");
  new Notice(`Synced ${messageParts.join(" and ")} for ${title}.`);
  return "";
};

async function syncSteamGridDbPoster({ app, obsidian, requestUrl, tp, normalizePath, title, steamAppId, steamGridDbGameId, apiKey, Notice, settings = DEFAULT_SETTINGS }) {
  try {
    let sgdbGame = null;
    if (steamGridDbGameId) {
      const gameDetails = await fetchSteamGridDbGameDetails(requestUrl, apiKey, steamGridDbGameId);
      if (gameDetails) {
        sgdbGame = { ...gameDetails, id: gameDetails.id || steamGridDbGameId };
      }
    }

    if (!sgdbGame && steamAppId) {
      sgdbGame = await findSteamGridDbGameBySteamId(requestUrl, apiKey, steamAppId);
    }

    if (!sgdbGame) {
      sgdbGame = await chooseSteamGridDbGame(tp, requestUrl, apiKey, title);
    }

    if (!sgdbGame) {
      new Notice("SteamGridDB poster skipped: no game selected.");
      return {};
    }

    const grids = await sgdbRequest(requestUrl, apiKey, `/grids/game/${sgdbGame.id}`);
    const gridCandidates = sortGridCandidates(Array.isArray(grids) ? grids : []);
    if (gridCandidates.length === 0) {
      new Notice(`No SteamGridDB grid images found for ${sgdbGame.name || title}.`);
      return {};
    }

    const selectedGrid = await chooseGrid({ app, obsidian, tp, grids: gridCandidates });
    if (!selectedGrid) {
      new Notice("SteamGridDB poster skipped: no image selected.");
      return {};
    }

    const posterFolder = normalizePath(settings.posterFolder || DEFAULT_SETTINGS.posterFolder);
    await ensureFolder(app, posterFolder);
    const preferredPosterPath = normalizePath(`${posterFolder}/${safeFileName(title)}${extensionForImage(selectedGrid)}`);
    const localPosterPath = await downloadBinaryToVault(app, requestUrl, selectedGrid.url, preferredPosterPath);

    const [hero, logo, icon] = await Promise.all([
      bestSteamGridDbAsset(requestUrl, apiKey, "heroes", sgdbGame.id),
      bestSteamGridDbAsset(requestUrl, apiKey, "logos", sgdbGame.id),
      bestSteamGridDbAsset(requestUrl, apiKey, "icons", sgdbGame.id),
    ]);
    const sgdbGameDetails = await fetchSteamGridDbGameDetails(requestUrl, apiKey, sgdbGame.id);
    const inferredSteamAppId = extractSteamAppIdFromSteamGridDbGame(sgdbGameDetails || sgdbGame);

    return {
      gameId: sgdbGame.id,
      steamAppId: inferredSteamAppId,
      localPosterPath,
      remotePosterUrl: selectedGrid.url,
      width: selectedGrid.width || "",
      height: selectedGrid.height || "",
      mime: selectedGrid.mime || "",
      hero,
      logo,
      icon,
    };
  } catch (error) {
    new Notice(`SteamGridDB poster sync failed: ${error.message || error}`);
    return {};
  }
}

function getEngineSettings(tp) {
  return {
    ...DEFAULT_SETTINGS,
    ...((tp && tp.vaultSteamSyncSettings) || {}),
  };
}

function getObsidianApi() {
  try {
    return require("obsidian");
  } catch (error) {
    return {};
  }
}

async function readSteamGridDbApiKey(app, settings = DEFAULT_SETTINGS) {
  if (String(settings.steamGridDbApiKey || "").trim()) {
    return String(settings.steamGridDbApiKey).trim();
  }

  return "";
}

function readSteamAppId(frontmatter) {
  const candidates = [
    frontmatter.steamId,
    frontmatter.steam_id,
    frontmatter.steam_app_id,
    frontmatter.external_ids && frontmatter.external_ids.steam,
    frontmatter.external_ids && frontmatter.external_ids.steam_app_id,
  ];
  const value = candidates.find((candidate) => candidate !== undefined && candidate !== null && String(candidate).trim() !== "");
  return value === undefined ? "" : String(value).trim();
}

function readSteamGridDbGameId(frontmatter) {
  const candidates = [
    frontmatter.external_ids && frontmatter.external_ids.steamgriddb,
    frontmatter.steamgriddb_media && frontmatter.steamgriddb_media.game_id,
    frontmatter.steamgriddb,
    frontmatter.steamgriddb_id,
    frontmatter.steamGridDbId,
  ];
  const value = candidates.find((candidate) => candidate !== undefined && candidate !== null && String(candidate).trim() !== "");
  return value === undefined ? "" : String(value).trim();
}

function readMediaGridColumns(frontmatter, settings = DEFAULT_SETTINGS) {
  return clampMediaGridColumns(
    frontmatter.steam_media_grid_columns ||
    frontmatter.media_grid_columns ||
    settings.defaultMediaGridColumns ||
    DEFAULT_SETTINGS.defaultMediaGridColumns
  );
}

function clampMediaGridColumns(value) {
  const number = Number.parseInt(String(value || ""), 10);
  if (!Number.isFinite(number)) return 2;
  return Math.min(6, Math.max(1, number));
}

function readPreservedSteamFields(frontmatter, steamAppId) {
  const fieldNames = [
    "steamId",
    "steam_id",
    "steam_app_id",
    "steamPlaytimeForever",
    "steam_playtime_forever",
    "steamgriddb",
  ];
  const fields = {};

  for (const name of fieldNames) {
    if (frontmatter[name] !== undefined && frontmatter[name] !== null && String(frontmatter[name]).trim() !== "") {
      fields[name] = frontmatter[name];
    }
  }

  if (steamAppId) {
    fields.steamId = normalizeIdValue(steamAppId);
  }

  return fields;
}

function restorePreservedSteamFields(frontmatter, fields) {
  for (const [name, value] of Object.entries(fields)) {
    if (frontmatter[name] === undefined || frontmatter[name] === null || String(frontmatter[name]).trim() === "") {
      frontmatter[name] = value;
    }
  }
}

function writeSteamAppIdFields(frontmatter, steamAppId) {
  if (!isPlainObject(frontmatter.external_ids)) frontmatter.external_ids = {};
  frontmatter.external_ids.steam = steamAppId;
  frontmatter.steamId = steamAppId;

  for (const alias of ["steam_id", "steam_app_id"]) {
    if (frontmatter[alias] !== undefined && frontmatter[alias] !== null && String(frontmatter[alias]).trim() !== "") {
      frontmatter[alias] = steamAppId;
    }
  }
}

function normalizeIdValue(value) {
  const text = String(value).trim();
  const number = Number(text);
  return Number.isNaN(number) ? text : number;
}

function idsMatch(left, right) {
  return String(normalizeIdValue(left)) === String(normalizeIdValue(right));
}

async function findSteamGridDbGameBySteamId(requestUrl, apiKey, steamAppId) {
  try {
    const data = await sgdbRequest(requestUrl, apiKey, `/games/steam/${encodeURIComponent(steamAppId)}`);
    return normalizeGameResult(data);
  } catch (error) {
    return null;
  }
}

async function chooseSteamGridDbGame(tp, requestUrl, apiKey, title) {
  const results = await sgdbRequest(requestUrl, apiKey, `/search/autocomplete/${encodeURIComponent(title)}`);
  const games = Array.isArray(results) ? results : [];
  if (games.length === 0) return null;
  if (games.length === 1) return games[0];

  const labels = games.slice(0, 20).map((game) => {
    const release = game.release_date || game.released || "";
    return `${game.name || "Untitled"}${release ? ` (${release})` : ""} - SGDB ${game.id}`;
  });
  return tp.system.suggester(labels, games.slice(0, 20), false, "Choose SteamGridDB game");
}

async function fetchSteamGridDbGameDetails(requestUrl, apiKey, gameId) {
  try {
    const data = await sgdbRequest(requestUrl, apiKey, `/games/id/${encodeURIComponent(gameId)}`);
    return normalizeGameResult(data);
  } catch (error) {
    return null;
  }
}

function extractSteamAppIdFromSteamGridDbGame(game) {
  if (!game || typeof game !== "object") return "";

  const directCandidates = [
    game.steam,
    game.steam_id,
    game.steam_app_id,
    game.steamAppId,
    game.steamappid,
    game.appid,
    game.external_ids && game.external_ids.steam,
  ];
  const direct = directCandidates.find((value) => isUsableId(value));
  if (direct !== undefined) return normalizeIdValue(direct);

  const collections = [
    game.types,
    game.external,
    game.external_ids,
    game.platforms,
  ];

  for (const collection of collections) {
    const found = findSteamIdInCollection(collection);
    if (found) return normalizeIdValue(found);
  }

  return "";
}

function findSteamIdInCollection(collection) {
  if (!collection) return "";

  if (Array.isArray(collection)) {
    for (const item of collection) {
      const found = findSteamIdInCollection(item);
      if (found) return found;
    }
    return "";
  }

  if (typeof collection === "object") {
    const label = String(collection.name || collection.type || collection.platform || collection.source || collection.key || "").toLowerCase();
    if (label.includes("steam")) {
      const value = collection.id || collection.uid || collection.appid || collection.app_id || collection.value;
      if (isUsableId(value)) return value;
    }

    for (const [key, value] of Object.entries(collection)) {
      if (String(key).toLowerCase().includes("steam") && isUsableId(value)) return value;
    }
  }

  return "";
}

function isUsableId(value) {
  return value !== undefined && value !== null && String(value).trim() !== "";
}

async function chooseGrid({ app, obsidian, tp, grids }) {
  const candidates = grids.slice(0, 30);
  const Modal = obsidian.Modal || (tp.obsidian && tp.obsidian.Modal);

  if (Modal && app) {
    return new Promise((resolve) => {
      class GridPreviewModal extends Modal {
        constructor() {
          super(app);
          this.resolved = false;
        }

        onOpen() {
          const { contentEl } = this;
          contentEl.empty();
          contentEl.createEl("h2", { text: "Choose SteamGridDB poster" });

          const helper = contentEl.createEl("p", {
            text: "Select a thumbnail to download it locally and use it as this note's poster.",
          });
          helper.style.marginTop = "0";
          helper.style.color = "var(--text-muted)";

          const gridEl = contentEl.createDiv();
          gridEl.style.display = "grid";
          gridEl.style.gridTemplateColumns = "repeat(auto-fill, minmax(150px, 1fr))";
          gridEl.style.gap = "12px";
          gridEl.style.maxHeight = "70vh";
          gridEl.style.overflowY = "auto";
          gridEl.style.paddingRight = "4px";

          candidates.forEach((grid, index) => {
            const card = gridEl.createDiv();
            card.tabIndex = 0;
            card.style.cursor = "pointer";
            card.style.border = "1px solid var(--background-modifier-border)";
            card.style.borderRadius = "8px";
            card.style.padding = "8px";
            card.style.background = "var(--background-secondary)";

            const image = card.createEl("img");
            image.src = grid.url;
            image.alt = `SteamGridDB poster ${index + 1}`;
            image.loading = "lazy";
            image.style.display = "block";
            image.style.width = "100%";
            image.style.aspectRatio = "2 / 3";
            image.style.objectFit = "cover";
            image.style.borderRadius = "6px";
            image.style.background = "var(--background-primary)";

            const details = card.createEl("div", { text: gridLabel(grid, index) });
            details.style.marginTop = "6px";
            details.style.fontSize = "12px";
            details.style.lineHeight = "1.35";
            details.style.color = "var(--text-muted)";

            const select = () => {
              this.resolved = true;
              resolve(grid);
              this.close();
            };
            card.addEventListener("click", select);
            card.addEventListener("keydown", (event) => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                select();
              }
            });
          });
        }

        onClose() {
          this.contentEl.empty();
          if (!this.resolved) resolve(null);
        }
      }

      new GridPreviewModal().open();
    });
  }

  const labels = candidates.map((grid, index) => {
    return gridLabel(grid, index);
  });
  return tp.system.suggester(labels, candidates, false, "Choose local poster image");
}

function gridLabel(grid, index) {
  const dimensions = grid.width && grid.height ? `${grid.width}x${grid.height}` : "unknown size";
  const mime = grid.mime || extensionForImage(grid).replace(".", "").toUpperCase();
  const style = Array.isArray(grid.style) ? grid.style.join(", ") : grid.style || "grid";
  return `${index + 1}. ${dimensions} ${mime} ${style} score:${grid.score ?? ""}`;
}

async function bestSteamGridDbAsset(requestUrl, apiKey, type, gameId) {
  try {
    const assets = await sgdbRequest(requestUrl, apiKey, `/${type}/game/${gameId}`);
    if (!Array.isArray(assets) || assets.length === 0) return null;
    return sortByScoreAndWebp(assets)[0] || null;
  } catch (error) {
    return null;
  }
}

async function fetchSteamStoreData(requestUrl, steamAppId) {
  try {
    const url = `https://store.steampowered.com/api/appdetails?appids=${encodeURIComponent(steamAppId)}&l=en&cc=us`;
    const response = await requestUrl({ url, method: "GET" });
    const payload = response.json || JSON.parse(response.text);
    const appPayload = payload[String(steamAppId)];
    if (!appPayload || !appPayload.success || !appPayload.data) return null;

    const data = appPayload.data;
    const storeUrl = `https://store.steampowered.com/app/${steamAppId}/`;
    const screenshotUrls = Array.isArray(data.screenshots)
      ? data.screenshots.map((shot) => normalizeRemoteUrl(shot.path_full || shot.path_thumbnail)).filter(Boolean)
      : [];
    const movies = Array.isArray(data.movies)
      ? data.movies.map((movie) => ({
          name: movie.name || "",
          thumbnail: normalizeRemoteUrl(movie.thumbnail || ""),
          webm: normalizeRemoteUrl(movie.webm && (movie.webm.max || movie.webm[480]) || ""),
          mp4: normalizeRemoteUrl(movie.mp4 && (movie.mp4.max || movie.mp4[480]) || ""),
          hls_h264: normalizeRemoteUrl(movie.hls_h264 || ""),
          dash_h264: normalizeRemoteUrl(movie.dash_h264 || ""),
          dash_av1: normalizeRemoteUrl(movie.dash_av1 || ""),
        }))
      : [];
    const aboutMarkdownForMedia = htmlToMarkdown(data.about_the_game || "");
    const detailedMarkdownForMedia = cleanDetailedMarkdown(
      htmlToMarkdown(data.detailed_description || ""),
      aboutMarkdownForMedia
    );
    const aboutImageUrls = [
      ...extractImageUrlsFromText(aboutMarkdownForMedia),
      ...extractImageUrlsFromText(detailedMarkdownForMedia),
    ].filter(isUsefulAboutImageUrl);
    const aboutVideoUrls = [
      ...extractPreferredVideoUrlsFromHtml(data.about_the_game || ""),
      ...extractPreferredVideoUrlsFromHtml(data.detailed_description || ""),
    ];

    return {
      app_id: Number.isNaN(Number(steamAppId)) ? steamAppId : Number(steamAppId),
      store_url: storeUrl,
      name: data.name || "",
      short_description_html: data.short_description || "",
      about_the_game_html: data.about_the_game || "",
      detailed_description_html: data.detailed_description || "",
      header: normalizeRemoteUrl(data.header_image || ""),
      screenshot_urls: screenshotUrls,
      movies,
      about_image_urls: uniqueUrls(aboutImageUrls),
      about_video_urls: uniqueUrls(aboutVideoUrls),
    };
  } catch (error) {
    return null;
  }
}

async function findSteamAppIdByStoreSearch(requestUrl, title) {
  const queries = steamSearchTitleVariants(title);

  for (const query of queries) {
    try {
      const url = `https://store.steampowered.com/api/storesearch/?term=${encodeURIComponent(query)}&l=en&cc=us`;
      const response = await requestUrl({ url, method: "GET" });
      const payload = response.json || JSON.parse(response.text);
      const items = Array.isArray(payload.items) ? payload.items : [];
      if (items.length === 0) continue;

      const candidate = bestSteamSearchResult(items, title, query);
      if (candidate && candidate.id) return candidate.id;
    } catch (error) {
      continue;
    }
  }

  return "";
}

async function downloadSteamStoreImages({ app, requestUrl, normalizePath, title, store, settings = DEFAULT_SETTINGS }) {
  const folder = normalizePath(`${settings.steamMediaFolder || DEFAULT_SETTINGS.steamMediaFolder}/${safeFileName(title)}`);
  await ensureFolder(app, folder);

  const tasks = [];
  addImageTask(tasks, "header", store.header, "header");

  store.screenshot_urls.forEach((url, index) => addImageTask(tasks, "screenshots", url, `screenshot-${pad(index + 1)}`));
  store.movies.forEach((movie, index) => addImageTask(tasks, "movie_thumbnails", movie.thumbnail, `movie-${pad(index + 1)}-thumbnail`));
  store.movies.forEach((movie, index) => addImageTask(tasks, "movie_videos", movie.mp4 || movie.webm, `movie-${pad(index + 1)}`));
  store.about_image_urls.forEach((url, index) => addImageTask(tasks, "about_images", url, `about-${pad(index + 1)}`));
  store.about_video_urls.forEach((url, index) => addImageTask(tasks, "about_videos", url, `about-video-${pad(index + 1)}`));

  const seen = new Set();
  const frontmatter = { folder };
  const byUrl = {};

  for (const task of tasks) {
    const normalizedUrl = normalizeRemoteUrl(task.url);
    if (!normalizedUrl || seen.has(normalizedUrl)) continue;
    seen.add(normalizedUrl);

    const preferredPath = normalizePath(`${folder}/${task.name}${extensionForMedia({ url: normalizedUrl })}`);
    let localPath = "";
    try {
      localPath = await downloadBinaryToVault(app, requestUrl, normalizedUrl, preferredPath);
    } catch (error) {
      continue;
    }

    const link = `[[${localPath}]]`;
    byUrl[normalizedUrl] = `!${link}`;
    byUrl[urlWithoutQuery(normalizedUrl)] = `!${link}`;
    byUrl[mediaUrlKey(normalizedUrl)] = `!${link}`;

    if (["screenshots", "movie_thumbnails", "movie_videos", "about_images", "about_videos"].includes(task.kind)) {
      if (!Array.isArray(frontmatter[task.kind])) frontmatter[task.kind] = [];
      frontmatter[task.kind].push(link);
    } else {
      frontmatter[task.kind] = link;
    }
  }

  return { frontmatter, byUrl };
}

function addImageTask(tasks, kind, url, name) {
  const normalizedUrl = normalizeRemoteUrl(url);
  if (!normalizedUrl) return;
  tasks.push({ kind, url: normalizedUrl, name });
}

function compactLocalMedia(localMedia) {
  const compact = {
    folder: localMedia.folder || "",
    header: localMedia.header || "",
    screenshots_count: Array.isArray(localMedia.screenshots) ? localMedia.screenshots.length : 0,
    movie_thumbnails_count: Array.isArray(localMedia.movie_thumbnails) ? localMedia.movie_thumbnails.length : 0,
    movie_videos_count: Array.isArray(localMedia.movie_videos) ? localMedia.movie_videos.length : 0,
    about_images_count: Array.isArray(localMedia.about_images) ? localMedia.about_images.length : 0,
    about_videos_count: Array.isArray(localMedia.about_videos) ? localMedia.about_videos.length : 0,
  };

  return Object.fromEntries(
    Object.entries(compact).filter(([, value]) => value !== "" && value !== null && value !== undefined)
  );
}

async function downloadBinaryToVault(app, requestUrl, url, localPath) {
  const normalizedUrl = normalizeRemoteUrl(url);
  const response = await requestUrl({
    url: normalizedUrl,
    method: "GET",
    headers: {
      Accept: acceptHeaderForUrl(normalizedUrl),
    },
  });
  const buffer = response.arrayBuffer;
  if (!buffer || buffer.byteLength === 0) {
    throw new Error(`Empty download response for ${url}`);
  }

  const contentType = getHeader(response.headers, "content-type");
  if (contentType && !isDownloadableContentType(contentType)) {
    throw new Error(`Unexpected content type ${contentType} for ${url}`);
  }
  const actualExtension = extensionForMime(contentType) || extensionForBuffer(buffer) || extensionForMedia({ url });
  const finalPath = replaceExtension(localPath, actualExtension);
  await app.vault.adapter.writeBinary(finalPath, buffer);
  return finalPath;
}

function buildSteamStoreSection(store, imageMap, localMedia, options = {}) {
  const about = htmlToMarkdown(store.about_the_game_html, imageMap);
  const detailed = cleanDetailedMarkdown(htmlToMarkdown(store.detailed_description_html, imageMap), about);
  const shortDescription = htmlToMarkdown(store.short_description_html, imageMap);
  const mediaGridColumns = clampMediaGridColumns(options.mediaGridColumns);
  const lines = [];

  const localHeroImages = [
    localMedia.header,
  ].filter(Boolean);

  localHeroImages.forEach((link) => lines.push(`!${link}`));

  if (shortDescription) {
    lines.push("", "### Short Description", "", shortDescription);
  }

  if (about) {
    lines.push("", "### About This Game", "", about);
  }

  if (detailed && detailed !== about) {
    lines.push("", "### Detailed Description", "", detailed);
  }

  if (Array.isArray(localMedia.screenshots) && localMedia.screenshots.length > 0) {
    lines.push("", "### Screenshots", "");
    appendMediaGrid(lines, localMedia.screenshots, "Screenshots");
  }

  if (Array.isArray(localMedia.movie_videos) && localMedia.movie_videos.length > 0) {
    lines.push("", "### Local Trailer Videos", "");
    appendMediaGrid(lines, localMedia.movie_videos, "Trailer Videos");
  }

  if (Array.isArray(store.movies) && store.movies.length > 0) {
    lines.push("", "### Movies And Trailers", "");
    store.movies.forEach((movie) => {
      const parts = [];
      if (movie.webm) parts.push(`[WEBM](${movie.webm})`);
      if (movie.mp4) parts.push(`[MP4](${movie.mp4})`);
      if (!movie.webm && !movie.mp4 && movie.hls_h264) parts.push(`[HLS stream](${movie.hls_h264})`);
      if (!movie.webm && !movie.mp4 && movie.dash_h264) parts.push(`[DASH stream](${movie.dash_h264})`);
      if (movie.thumbnail) parts.push(`[thumbnail](${movie.thumbnail})`);
      lines.push(`- ${movie.name || "Trailer"}${parts.length ? `: ${parts.join(" / ")}` : ""}`);
    });
  }

  return lines.join("\n").trim();
}

function formatSteamStoreSection(body) {
  if (!body || !String(body).trim()) return "";
  return `\n\n## Steam Store\n\n${String(body).trim()}\n`;
}

function appendMediaGrid(lines, links, title) {
  const mediaLinks = Array.isArray(links) ? links.filter(Boolean) : [];
  if (mediaLinks.length === 0) return;

  lines.push(`> [!steam-media-grid]+ ${title || "Media"}`);
  mediaLinks.forEach((link, index) => {
    lines.push(`> !${String(link).trim().replace(/^!/, "")}`);
    if (index < mediaLinks.length - 1) {
      lines.push(">");
    }
  });
}

function getActiveMarkdownEditor(app, obsidian, file) {
  const MarkdownView = obsidian.MarkdownView || null;
  const activeView = app.workspace.getActiveViewOfType && MarkdownView
    ? app.workspace.getActiveViewOfType(MarkdownView)
    : null;
  const activeEditor = activeView && activeView.file && activeView.file.path === file.path
    ? activeView.editor
    : null;

  if (activeEditor) return activeEditor;

  const workspaceEditor = app.workspace.activeEditor;
  if (
    workspaceEditor &&
    workspaceEditor.file &&
    workspaceEditor.file.path === file.path &&
    workspaceEditor.editor
  ) {
    return workspaceEditor.editor;
  }

  return null;
}

function createSteamSyncMarker() {
  return `%%STEAM_SYNC_INSERT_${Date.now()}_${Math.random().toString(36).slice(2)}%%`;
}

async function insertMarkerAtCursor(app, file, cursor, marker) {
  if (!cursor || !marker) return false;
  let inserted = false;

  await app.vault.process(file, (content) => {
    if (!isSafeCursorForBody(content, cursor)) return content;

    const offset = cursorToOffset(content, cursor);
    if (offset < 0) return content;

    inserted = true;
    return `${content.slice(0, offset).trimEnd()}\n\n${marker}\n\n${content.slice(offset).trimStart()}`;
  });

  return inserted;
}

async function replaceMarkerWithText(app, file, marker, text) {
  if (!marker || !text) return false;
  let replaced = false;

  await app.vault.process(file, (content) => {
    if (!content.includes(marker)) return content;
    replaced = true;
    return content.replace(marker, text.trim()).replace(/\n{4,}/g, "\n\n\n");
  });

  return replaced;
}

function cursorToOffset(content, cursor) {
  if (!cursor || !Number.isFinite(cursor.line) || !Number.isFinite(cursor.ch)) return -1;

  const lines = String(content || "").split(/\n/);
  if (cursor.line < 0 || cursor.line >= lines.length) return -1;

  let offset = 0;
  for (let index = 0; index < cursor.line; index += 1) {
    offset += lines[index].length + 1;
  }

  return offset + Math.min(Math.max(cursor.ch, 0), lines[cursor.line].length);
}

function isSafeCursorForBody(content, cursor) {
  if (!cursor || !Number.isFinite(cursor.line)) return false;

  const frontmatterEnd = frontmatterEndLine(content);
  if (frontmatterEnd === -2) return false;
  if (frontmatterEnd >= 0 && cursor.line <= frontmatterEnd) return false;

  return true;
}

function frontmatterEndLine(content) {
  const lines = String(content || "").split(/\r?\n/);
  if (lines[0] !== "---") return -1;

  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index].trim() === "---") return index;
  }

  return -2;
}

function markdownBodyStartIndex(content) {
  const text = String(content || "");
  if (!text.startsWith("---")) return 0;

  const match = text.match(/^---\s*\r?\n[\s\S]*?\r?\n---\s*(?:\r?\n|$)/);
  return match ? match[0].length : text.length;
}

function hasTopLevelSection(content, heading) {
  const bodyStart = markdownBodyStartIndex(content);
  const body = String(content || "").slice(bodyStart);
  const headingPattern = new RegExp(`^${escapeRegExp(heading)}\\s*$`, "m");
  return headingPattern.test(body);
}

async function upsertTopLevelSection(app, file, heading, body) {
  await app.vault.process(file, (content) => {
    const section = `${heading}\n\n${body.trim()}\n`;
    const bodyStart = markdownBodyStartIndex(content);
    const prefix = content.slice(0, bodyStart);
    const markdownBody = content.slice(bodyStart);
    const headingPattern = new RegExp(`^${escapeRegExp(heading)}\\s*$`, "m");
    const match = markdownBody.match(headingPattern);

    if (!match) {
      return `${content.trimEnd()}\n\n${section}`;
    }

    const start = bodyStart + match.index;
    const afterHeading = start + match[0].length;
    const rest = content.slice(afterHeading);
    const nextHeading = rest.search(/\n## [^\n]+/);
    const end = nextHeading === -1 ? content.length : afterHeading + nextHeading;

    return `${prefix}${content.slice(bodyStart, start).trimEnd()}\n\n${section}\n${content.slice(end).trimStart()}`.trimEnd() + "\n";
  });
}

async function replaceTopLevelSectionIfExists(app, file, heading, body) {
  let replaced = false;

  await app.vault.process(file, (content) => {
    const section = `${heading}\n\n${body.trim()}\n`;
    const bodyStart = markdownBodyStartIndex(content);
    const markdownBody = content.slice(bodyStart);
    const headingPattern = new RegExp(`^${escapeRegExp(heading)}\\s*$`, "m");
    const match = markdownBody.match(headingPattern);

    if (!match) return content;

    replaced = true;
    const start = bodyStart + match.index;
    const afterHeading = start + match[0].length;
    const rest = content.slice(afterHeading);
    const nextHeading = rest.search(/\n## [^\n]+/);
    const end = nextHeading === -1 ? content.length : afterHeading + nextHeading;

    return `${content.slice(0, start).trimEnd()}\n\n${section}\n${content.slice(end).trimStart()}`.trimEnd() + "\n";
  });

  return replaced;
}

async function sgdbRequest(requestUrl, apiKey, path) {
  const response = await requestUrl({
    url: `${SGDB_BASE_URL}${path}`,
    method: "GET",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
  });
  const body = response.json || JSON.parse(response.text);
  if (body && body.success === false) {
    throw new Error(body.errors ? body.errors.join(", ") : "SteamGridDB request failed.");
  }
  return body && Object.prototype.hasOwnProperty.call(body, "data") ? body.data : body;
}

function normalizeGameResult(data) {
  if (!data) return null;
  if (Array.isArray(data)) return data[0] || null;
  return data;
}

function sortGridCandidates(grids) {
  return grids
    .filter((grid) => grid && grid.url)
    .sort((a, b) => gridScore(b) - gridScore(a));
}

function gridScore(grid) {
  const width = Number(grid.width || 0);
  const height = Number(grid.height || 0);
  const ratio = width && height ? width / height : 0;
  const isPortrait = width > 0 && height > width;
  const isBoxArt = ratio > 0.62 && ratio < 0.72;
  const isWebp = String(grid.mime || grid.url || "").toLowerCase().includes("webp");
  return (
    (isPortrait ? 1000 : 0) +
    (isBoxArt ? 500 : 0) +
    (isWebp ? 100 : 0) +
    Number(grid.score || 0)
  );
}

function sortByScoreAndWebp(assets) {
  return assets
    .filter((asset) => asset && asset.url)
    .sort((a, b) => {
      const webpDiff = Number(String(b.mime || b.url || "").toLowerCase().includes("webp")) -
        Number(String(a.mime || a.url || "").toLowerCase().includes("webp"));
      if (webpDiff !== 0) return webpDiff;
      return Number(b.score || 0) - Number(a.score || 0);
    });
}

function htmlToMarkdown(html, imageMap = {}) {
  if (!html) return "";
  let text = String(html);

  text = text.replace(/<script[\s\S]*?<\/script>/gi, "");
  text = text.replace(/<style[\s\S]*?<\/style>/gi, "");
  text = text.replace(/<video[\s\S]*?<\/video>/gi, (tag) => {
    return mediaMarkdownForUrl(preferredVideoUrl(extractVideoUrlsFromText(tag)), imageMap);
  });
  text = text.replace(/<img[^>]+src=["']([^"']+)["'][^>]*>/gi, (_, src) => {
    const url = normalizeRemoteUrl(src);
    return mediaMarkdownForUrl(url, imageMap);
  });
  text = text.replace(/<source[^>]+src=["']([^"']+\.(?:mp4|webm)(?:\?[^"']*)?)["'][^>]*>/gi, (_, src) => {
    const url = normalizeRemoteUrl(src);
    return mediaMarkdownForUrl(url, imageMap);
  });
  text = text.replace(/<br\s*\/?>/gi, "\n");
  text = text.replace(/<\/(p|div|section|blockquote|h[1-6])>/gi, "\n\n");
  text = text.replace(/<li[^>]*>/gi, "- ");
  text = text.replace(/<\/li>/gi, "\n");
  text = text.replace(/<h[1-6][^>]*>/gi, "#### ");
  text = text.replace(/<strong[^>]*>|<b[^>]*>/gi, "**");
  text = text.replace(/<\/strong>|<\/b>/gi, "**");
  text = text.replace(/<em[^>]*>|<i[^>]*>/gi, "_");
  text = text.replace(/<\/em>|<\/i>/gi, "_");
  text = text.replace(/<[^>]+>/g, "");
  text = decodeHtmlEntities(text);
  text = text.replace(/[ \t]+\n/g, "\n");
  text = text.replace(/\n{3,}/g, "\n\n");
  return text.trim();
}

function cleanDetailedMarkdown(detailed, about) {
  const cleaned = removeDuplicateAboutSections(String(detailed || ""), String(about || ""));
  return isDuplicateMarkdown(cleaned, about) ? "" : cleaned;
}

function removeDuplicateAboutSections(markdown, about) {
  if (!markdown || !about) return String(markdown || "").trim();

  const sections = splitMarkdownHeadingSections(markdown);
  let changed = false;
  const kept = sections.filter((section) => {
    if (!isAboutGameHeading(section.heading)) return true;
    if (!isDuplicateMarkdown(section.body, about)) return true;
    changed = true;
    return false;
  });

  const result = (changed ? kept : sections)
    .map((section) => section.text)
    .join("\n\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return isDuplicateMarkdown(result, about) ? "" : result;
}

function splitMarkdownHeadingSections(markdown) {
  const lines = String(markdown || "").split(/\r?\n/);
  const sections = [];
  let current = { heading: "", lines: [] };

  for (const line of lines) {
    const heading = line.match(/^(#{1,6})\s+(.+?)\s*$/);
    if (heading) {
      if (current.lines.length > 0) sections.push(markdownSectionFromLines(current.heading, current.lines));
      current = { heading: heading[2], lines: [line] };
    } else {
      current.lines.push(line);
    }
  }

  if (current.lines.length > 0) sections.push(markdownSectionFromLines(current.heading, current.lines));
  return sections;
}

function markdownSectionFromLines(heading, lines) {
  const text = lines.join("\n").trim();
  const body = heading ? lines.slice(1).join("\n").trim() : text;
  return { heading, body, text };
}

function isAboutGameHeading(heading) {
  return /^about\s+(?:(?:this|the)\s+)?game$/i.test(String(heading || "").trim());
}

function isDuplicateMarkdown(candidate, reference) {
  const candidateText = normalizeComparableMarkdown(candidate);
  const referenceText = normalizeComparableMarkdown(reference);

  if (!candidateText || !referenceText) return false;
  if (candidateText === referenceText) return true;

  const shorter = candidateText.length < referenceText.length ? candidateText : referenceText;
  const longer = candidateText.length < referenceText.length ? referenceText : candidateText;
  if (shorter.length > 200 && longer.includes(shorter) && shorter.length / longer.length > 0.72) return true;

  return tokenJaccard(candidateText, referenceText) >= 0.86;
}

function normalizeComparableMarkdown(markdown) {
  return String(markdown || "")
    .replace(/!\[\[[^\]]+\]\]/g, " ")
    .replace(/!\[[^\]]*\]\([^)]+\)/g, " ")
    .replace(/\[[^\]]+\]\([^)]+\)/g, " ")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/[`*_~|>[\](){}:;,.!?'"“”‘’™®•·■​-]/g, " ")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

function tokenJaccard(left, right) {
  const leftTokens = new Set(String(left || "").split(/\s+/).filter((token) => token.length > 2));
  const rightTokens = new Set(String(right || "").split(/\s+/).filter((token) => token.length > 2));
  if (leftTokens.size === 0 || rightTokens.size === 0) return 0;

  let intersection = 0;
  leftTokens.forEach((token) => {
    if (rightTokens.has(token)) intersection += 1;
  });
  const union = new Set([...leftTokens, ...rightTokens]).size;
  return union === 0 ? 0 : intersection / union;
}

function mediaMarkdownForUrl(url, mediaMap = {}) {
  if (!url) return "";
  const normalizedUrl = normalizeRemoteUrl(url);
  if (mediaMap[normalizedUrl]) return mediaMap[normalizedUrl];
  if (mediaMap[urlWithoutQuery(normalizedUrl)]) return mediaMap[urlWithoutQuery(normalizedUrl)];
  if (mediaMap[mediaUrlKey(normalizedUrl)]) return mediaMap[mediaUrlKey(normalizedUrl)];
  if (isVideoUrl(normalizedUrl)) return `[Steam video](${normalizedUrl})`;
  return `![](${normalizedUrl})`;
}

function preferredVideoUrl(urls) {
  const candidates = uniqueUrls(Array.isArray(urls) ? urls : []);
  return candidates.find((url) => hasPathExtension(url, "webm")) ||
    candidates.find((url) => hasPathExtension(url, "mp4")) ||
    candidates[0] ||
    "";
}

function extractPreferredVideoUrlsFromHtml(html) {
  const source = String(html || "");
  const urls = [];
  const videoRegex = /<video[\s\S]*?<\/video>/gi;
  let match;

  while ((match = videoRegex.exec(source))) {
    const preferred = preferredVideoUrl(extractVideoUrlsFromText(match[0]));
    if (preferred) urls.push(preferred);
  }

  if (urls.length === 0) {
    return extractVideoUrlsFromText(source);
  }

  return uniqueUrls(urls);
}

function extractImageUrlsFromHtml(html) {
  const urls = [];
  const regex = /<img[^>]+src=["']([^"']+)["'][^>]*>/gi;
  let match;
  while ((match = regex.exec(String(html || "")))) {
    urls.push(normalizeRemoteUrl(match[1]));
  }
  return uniqueUrls(urls);
}

function extractImageUrlsFromText(text) {
  const urls = [];
  const source = String(text || "").replace(/\\\//g, "/").replace(/&amp;/g, "&");
  const attrRegex = /\b(?:src|data-src|href)=["']([^"']+\.(?:avif|webp|png|jpe?g)(?:\?[^"']*)?)["']/gi;
  const urlRegex = /https?:\/\/[^"'\\\s<>]+\.(?:avif|webp|png|jpe?g)(?:\?[^"'\\\s<>]*)?/gi;
  let match;

  while ((match = attrRegex.exec(source))) {
    urls.push(normalizeRemoteUrl(match[1]));
  }
  while ((match = urlRegex.exec(source))) {
    urls.push(normalizeRemoteUrl(match[0]));
  }

  return uniqueUrls(urls);
}

function extractVideoUrlsFromText(text) {
  const urls = [];
  const source = String(text || "").replace(/\\\//g, "/").replace(/&amp;/g, "&");
  const attrRegex = /\b(?:src|data-src|href)=["']([^"']+\.(?:mp4|webm)(?:\?[^"']*)?)["']/gi;
  const urlRegex = /https?:\/\/[^"'\\\s<>]+\.(?:mp4|webm)(?:\?[^"'\\\s<>]*)?/gi;
  let match;

  while ((match = attrRegex.exec(source))) {
    urls.push(normalizeRemoteUrl(match[1]));
  }
  while ((match = urlRegex.exec(source))) {
    urls.push(normalizeRemoteUrl(match[0]));
  }

  return uniqueUrls(urls);
}

function isVideoUrl(url) {
  try {
    return /\.(mp4|webm)$/i.test(new URL(normalizeRemoteUrl(url)).pathname);
  } catch (error) {
    return /\.(mp4|webm)(?:\?|$)/i.test(String(url));
  }
}

function hasPathExtension(url, extension) {
  try {
    return new URL(normalizeRemoteUrl(url)).pathname.toLowerCase().endsWith(`.${extension}`);
  } catch (error) {
    return new RegExp(`\\.${escapeRegExp(extension)}(?:\\?|$)`, "i").test(String(url));
  }
}

function isUsefulAboutImageUrl(url) {
  const normalized = normalizeRemoteUrl(url).toLowerCase();
  if (!normalized) return false;
  if (normalized.includes(".poster.avif")) return false;
  return true;
}

function isSteamAssetUrl(url) {
  try {
    const host = new URL(normalizeRemoteUrl(url)).hostname;
    return /steamstatic\.com$|akamaihd\.net$|steamcdn-a\.akamaihd\.net$/.test(host);
  } catch (error) {
    return false;
  }
}

function normalizeRemoteUrl(url) {
  if (!url) return "";
  let normalized = String(url)
    .trim()
    .replace(/\\u0026/gi, "&")
    .replace(/\\u002f/gi, "/")
    .replace(/\\\//g, "/")
    .replace(/&amp;/g, "&");
  if (normalized.startsWith("//")) normalized = `https:${normalized}`;
  return normalized;
}

function urlWithoutQuery(url) {
  try {
    const parsed = new URL(normalizeRemoteUrl(url));
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString();
  } catch (error) {
    return String(url || "").split(/[?#]/)[0];
  }
}

function mediaUrlKey(url) {
  try {
    const parsed = new URL(normalizeRemoteUrl(url));
    return `${parsed.hostname}${parsed.pathname}`.toLowerCase();
  } catch (error) {
    return urlWithoutQuery(url).toLowerCase();
  }
}

function normalizeTitleForMatch(title) {
  return String(title || "")
    .toLowerCase()
    .replace(/[™®:._-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function steamSearchTitleVariants(title) {
  const raw = String(title || "").trim();
  const variants = [
    raw,
    raw.replace(/\([^)]*\)/g, " "),
    raw.replace(/\[[^\]]*\]/g, " "),
  ];

  const separatorMatch = raw.match(/^(.+?)\s*[:\-–—]\s+(.+)$/);
  if (separatorMatch) {
    variants.push(separatorMatch[1]);
    variants.push(`${separatorMatch[1]} ${separatorMatch[2]}`);
  }

  variants.push(raw.replace(/\b(hawk\s+ops|open\s+beta|closed\s+beta|alpha|beta|demo|playtest|test)\b/gi, " "));

  return uniqueValues(
    variants
      .map((value) => value.replace(/[™®]/g, " ").replace(/\s*[:\-–—]\s*$/g, " ").replace(/\s+/g, " ").trim())
      .filter((value) => value.length >= 3)
  );
}

function uniqueValues(values) {
  const seen = new Set();
  return values.filter((value) => {
    if (seen.has(value)) return false;
    seen.add(value);
    return true;
  });
}

function bestSteamSearchResult(items, originalTitle, query) {
  const scored = items
    .filter((item) => item && item.id && item.type === "app")
    .map((item, index) => ({
      item,
      score: steamSearchScore(item.name || "", originalTitle, query, index),
    }))
    .filter((entry) => entry.score >= 50)
    .sort((left, right) => right.score - left.score);

  return scored.length > 0 ? scored[0].item : null;
}

function steamSearchScore(candidateTitle, originalTitle, query, index) {
  const candidate = normalizeTitleForMatch(candidateTitle);
  const original = normalizeTitleForMatch(originalTitle);
  const search = normalizeTitleForMatch(query);
  if (!candidate || !search) return 0;

  let score = 0;
  if (candidate === original) score += 120;
  if (candidate === search) score += 110;
  if (original && (candidate.includes(original) || original.includes(candidate))) score += 55;
  if (search && (candidate.includes(search) || search.includes(candidate))) score += 70;
  score += tokenJaccard(candidate, original) * 45;
  score += tokenJaccard(candidate, search) * 60;
  score += Math.max(0, 20 - index);

  return score;
}

function acceptHeaderForUrl(url) {
  if (isAvifUrl(url)) {
    return "image/webp,image/png,image/jpeg,image/avif,video/mp4,video/webm,*/*";
  }
  return "image/webp,image/png,image/jpeg,video/mp4,video/webm,*/*";
}

function isAvifUrl(url) {
  try {
    const parsed = new URL(normalizeRemoteUrl(url));
    const format = parsed.searchParams.get("format") || parsed.searchParams.get("fm");
    return parsed.pathname.toLowerCase().endsWith(".avif") || String(format || "").toLowerCase() === "avif";
  } catch (error) {
    return /\.avif(?:\?|$)/i.test(String(url));
  }
}

function uniqueUrls(urls) {
  const seen = new Set();
  return urls
    .map(normalizeRemoteUrl)
    .filter(Boolean)
    .filter((url) => {
      if (seen.has(url)) return false;
      seen.add(url);
      return true;
    });
}

function extensionForImage(image) {
  const mime = String(image.mime || "").toLowerCase();
  if (mime.includes("avif")) return ".avif";
  if (mime.includes("webp")) return ".webp";
  if (mime.includes("png")) return ".png";
  if (mime.includes("jpeg") || mime.includes("jpg")) return ".jpg";

  try {
    const parsed = new URL(normalizeRemoteUrl(image.url));
    const format = parsed.searchParams.get("format") || parsed.searchParams.get("fm");
    if (format && /^avif$/i.test(format)) return ".avif";
    if (format && /^(webp|png|jpe?g)$/i.test(format)) {
      return `.${format.toLowerCase().replace("jpeg", "jpg")}`;
    }
    if (parsed.pathname.match(/\.avif$/i)) return ".avif";
    const extension = parsed.pathname.match(/\.(webp|png|jpe?g)$/i);
    return extension ? `.${extension[1].toLowerCase().replace("jpeg", "jpg")}` : ".jpg";
  } catch (error) {
    return ".jpg";
  }
}

function extensionForMedia(media) {
  const url = normalizeRemoteUrl(media.url || "");
  const mime = String(media.mime || "").toLowerCase();
  if (mime.includes("mp4")) return ".mp4";
  if (mime.includes("webm")) return ".webm";
  if (mime.includes("avif")) return ".avif";
  if (mime.includes("webp")) return ".webp";
  if (mime.includes("png")) return ".png";
  if (mime.includes("jpeg") || mime.includes("jpg")) return ".jpg";

  try {
    const parsed = new URL(url);
    const format = parsed.searchParams.get("format") || parsed.searchParams.get("fm");
    if (format && /^avif$/i.test(format)) return ".avif";
    if (format && /^(mp4|webm|webp|png|jpe?g)$/i.test(format)) {
      return `.${format.toLowerCase().replace("jpeg", "jpg")}`;
    }
    if (parsed.pathname.match(/\.avif$/i)) return ".avif";
    const extension = parsed.pathname.match(/\.(mp4|webm|webp|png|jpe?g)$/i);
    return extension ? `.${extension[1].toLowerCase().replace("jpeg", "jpg")}` : ".bin";
  } catch (error) {
    return ".bin";
  }
}

function extensionForMime(contentType) {
  const mime = String(contentType || "").split(";")[0].trim().toLowerCase();
  if (mime === "image/avif") return ".avif";
  if (mime === "image/webp") return ".webp";
  if (mime === "image/png") return ".png";
  if (mime === "image/jpeg" || mime === "image/jpg") return ".jpg";
  if (mime === "video/mp4") return ".mp4";
  if (mime === "video/webm") return ".webm";
  return "";
}

function isDownloadableContentType(contentType) {
  const mime = String(contentType || "").split(";")[0].trim().toLowerCase();
  return !mime || mime.startsWith("image/") || mime.startsWith("video/") || mime === "application/octet-stream";
}

function extensionForBuffer(buffer) {
  const bytes = new Uint8Array(buffer.slice(0, Math.min(buffer.byteLength, 32)));
  const ascii = Array.from(bytes).map((byte) => String.fromCharCode(byte)).join("");

  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return ".jpg";
  if (bytes[0] === 0x89 && ascii.slice(1, 4) === "PNG") return ".png";
  if (ascii.slice(0, 4) === "RIFF" && ascii.slice(8, 12) === "WEBP") return ".webp";
  if (ascii.slice(4, 8) === "ftyp" && ascii.slice(8, 12).match(/avif|avis/)) return ".avif";
  if (ascii.slice(4, 8) === "ftyp") return ".mp4";

  return "";
}

function getHeader(headers, name) {
  if (!headers) return "";
  const target = String(name).toLowerCase();
  if (typeof headers.get === "function") {
    return headers.get(name) || headers.get(target) || "";
  }
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === target) return headers[key];
  }
  return "";
}

function replaceExtension(path, extension) {
  const safeExtension = extension && extension.startsWith(".") ? extension : ".bin";
  return String(path).replace(/\.(mp4|webm|avif|webp|png|jpe?g|bin)$/i, safeExtension);
}

function normalizeJsonStringMetadata(frontmatter) {
  for (const key of ["external_ids", "raw_import", "steamgriddb_media", "steam_media"]) {
    if (typeof frontmatter[key] !== "string") continue;
    const text = frontmatter[key].trim();
    if (!text.startsWith("{") || !text.endsWith("}")) continue;

    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        frontmatter[key] = parsed;
      }
    } catch (error) {
      // Leave non-JSON strings untouched.
    }
  }
}

function safeFileName(name) {
  return String(name)
    .replace(/[\\/:*?"<>|#^[\]]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
}

async function ensureFolder(app, folder) {
  const parts = folder.split("/");
  let current = "";
  for (const part of parts) {
    current = current ? `${current}/${part}` : part;
    if (!(await app.vault.adapter.exists(current))) {
      await app.vault.createFolder(current);
    }
  }
}

function pad(number) {
  return String(number).padStart(2, "0");
}

function todayIso() {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function decodeHtmlEntities(value) {
  return String(value)
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}


return exported;
})();
