// ==UserScript==
// @name         BiliPin
// @namespace    BiliPin
// @version      1.3.0
// @description  手动测速、选择并锁定哔哩哔哩视频和音频的 CDN 。
// @license      MIT
// @match        https://www.bilibili.com/video/*
// @match        https://www.bilibili.com/bangumi/play/*
// @match        https://www.bilibili.com/list/*
// @match        https://www.bilibili.com/medialist/play/*
// @match        https://www.bilibili.com/cheese/play/*
// @match        https://www.bilibili.com/festival/*
// @match        https://player.bilibili.com/*
// @run-at       document-start
// @early-start
// @grant        unsafeWindow
// @grant        CAT_scriptLoaded
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        GM_registerMenuCommand
// @grant        GM_addStyle
// @grant        GM_xmlhttpRequest
// @grant        window.onurlchange
// @connect      bilivideo.com
// @connect      bilivideo.cn
// @connect      upos-hz-mirrorakam.akamaized.net
// ==/UserScript==

(async function () {
  "use strict";

  // 播放器子域也沿用主站作为 Referer 和地址解析基准，测速请求只发往 CDN。
  const MAIN_HOST = "www.bilibili.com";
  const MAIN_URL = `https://${MAIN_HOST}/`;
  const AKAMAI = "upos-hz-mirrorakam.akamaized.net";
  const mirrors = (...names) =>
    names.map((name) => `upos-sz-mirror${name}.bilivideo.com`);
  // 组的声明顺序就是默认顺序，海外线路统一归入海外组。
  const BUILTIN = new Map();
  for (const [group, hosts] of [
    [
      "阿里云",
      [
        ...mirrors("ali", "alib", "alidisp", "alio1"),
        "upos-tf-all-ali.bilivideo.com",
      ],
    ],
    [
      "腾讯云",
      [
        ...mirrors("cos", "cosb", "cosdisp", "coso1"),
        "upos-tf-all-tx.bilivideo.com",
      ],
    ],
    [
      "华为云",
      [
        ...mirrors("08c", "08ct", "08h", "hw", "hwb", "hwdisp", "hwo1"),
        "upos-tf-all-hw.bilivideo.com",
      ],
    ],
    ["百度云", mirrors("bd", "bdb", "bos")],
    ["海外", [AKAMAI, ...mirrors("aliov", "bdov", "cosov", "hwov")]],
  ]) {
    for (const host of hosts.sort()) BUILTIN.set(host, group);
  }
  const HOSTS = [...BUILTIN.keys()];
  const MIB = 1024 * 1024;
  const SAMPLE_SIZE = 4 * MIB;
  const CACHE_VERSION = 3;

  function validHost(host) {
    if (host === AKAMAI) return true;
    return (
      typeof host === "string" &&
      /^(?:[a-z0-9-]+\.)+bilivideo\.(?:com|cn)(?::\d{1,5})?$/.test(host) &&
      (!host.includes(":") || Number(host.split(":")[1]) <= 65535)
    );
  }

  // 单独截取主机部分，保留原始路径、参数顺序、转义、重复参数和片段。
  function protocol(url, base) {
    return (
      (url.startsWith("//") ? base : url).split(":", 1)[0].toLowerCase() + ":"
    );
  }

  function hostKey(host, url, base) {
    const colon = host.indexOf(":");
    if (colon < 0) return host;
    if (!/^\d{1,5}$/.test(host.slice(colon + 1))) return host;
    const port = Number(host.slice(colon + 1));
    const defaultPort = protocol(url, base) === "https:" ? 443 : 80;
    return port === defaultPort ? host.slice(0, colon) : host;
  }

  const MEDIA_URL =
    /^(?:https?:)?\/\/([^/?#\\\s]+)\/[^?#\\\s]*\.(?:m4s|mp4|flv|m4a)(?=[?#]|$)/i;
  const RESOURCE_URL = /^(?:https?:)?\/\/([^/?#\\\s]+)\/v1\/resource/i;

  // 其他域名的原始媒体地址只能原样回退，不得用作模板或锁定目标。
  function playbackHost(url, base = MAIN_URL) {
    if (typeof url !== "string") return "";
    const match = MEDIA_URL.exec(url) || RESOURCE_URL.exec(url);
    if (!match) return "";
    const host = hostKey(match[1].toLowerCase(), url, base);
    if (validHost(host)) return host;
    if (!/^(?:[a-z0-9-]+\.)+[a-z0-9-]+(?::\d{1,5})?$/.test(host)) return "";
    try {
      return new URL(url, base).host === host ? host : "";
    } catch {
      return "";
    }
  }

  function mediaHost(url, base) {
    const host = playbackHost(url, base);
    return validHost(host) && MEDIA_URL.test(url) ? host : "";
  }

  // 仅识别播放来源。IPv4 和 .net 并不因此成为可锁定的目标。
  function resourceHost(url, base) {
    if (typeof url !== "string" || !RESOURCE_URL.test(url)) return "";
    const host = playbackHost(url, base);
    const name = host.split(":")[0];
    return validHost(host) ||
      /^(?:\d{1,3}\.){3}\d{1,3}$/.test(name) ||
      /^(?:[a-z0-9-]+\.)*mcdn\.bilivideo\.net$/.test(name)
      ? host
      : "";
  }

  const isMirror = (host) => /^upos-(?:sz|hz|bstar)-mirror/.test(host);
  const isSegment = (url) =>
    url && !RESOURCE_URL.test(url) && /\.m4s$/i.test(url.split(/[?#]/, 1)[0]);
  const preferMirror = (urls) =>
    urls.find((url) => isMirror(mediaHost(url))) || urls[0];
  const MCDN = "MCDN · PCDN";
  const FALLBACK_ORDER = ["TF", "Mirror", "BCache", "UPOS", MCDN, "PCDN"];

  function cdnType(host, urls = []) {
    const name = host.split(":")[0].toLowerCase();
    if (/^upos-tf-all-/.test(name)) return "TF";
    if (isMirror(name)) return "Mirror";
    const os = new Set();
    for (const url of urls) {
      for (const value of new URL(url, MAIN_URL).searchParams.getAll("os"))
        os.add(value.toLowerCase());
    }
    if (os.has("bcache") || /^cn-[a-z0-9-]+\.bilivideo\.(?:com|cn)$/.test(name))
      return "BCache";
    if (os.has("upos") || /^upos-sz-estg[a-z0-9-]*\.bilivideo\.com$/.test(name))
      return "UPOS";
    return /(^|\.)mcdn\.bilivideo\.(com|cn)$/.test(name) ? MCDN : "PCDN";
  }

  function switchUrl(url, target, track) {
    const resource = resourceHost(url, track?.base);
    const from = resource || mediaHost(url, track?.base);
    if (!from || !validHost(target) || from === target) return url;
    // Akamai 只用同轨备用地址。特殊路径即使以 .m4s 结尾也不能直接换主机。
    if (target === AKAMAI) return track?.akamai || url;
    if (resource || from === AKAMAI) {
      if (!track?.regular) return url;
      url = track.regular;
    }
    return url.replace(/^((?:https?:)?\/\/)[^/]+/i, "$1" + target);
  }

  // 先读取主备字段和轨道身份。只在提交期间持有页面对象，历史记录只留值快照。
  function collectTracks(payload, base) {
    const entries = [];
    function visit(item, kind, index, part) {
      if (!item || typeof item !== "object") return;
      const keys = kind === "durl" ? ["url"] : ["baseUrl", "base_url"];
      const fields = {};
      for (const key of [...keys, "backupUrl", "backup_url"]) {
        const value = item[key];
        if (key.startsWith("backup") && key in item)
          fields[key] = Array.isArray(value) ? value.slice() : null;
        else if (typeof value === "string" && keys.includes(key))
          fields[key] = value;
      }
      const known = (url) => playbackHost(url, base);
      const primary = keys.map((key) => fields[key]).filter(known);
      const backups = [
        ...(fields.backupUrl ?? []),
        ...(fields.backup_url ?? []),
      ].filter(known);
      const urls = [...new Set([...primary, ...backups])];
      if (!urls.length) return;
      const regular = urls.filter((url) => {
        const host = mediaHost(url, base);
        return host && host !== AKAMAI && !resourceHost(url, base);
      });
      const akamai = backups.filter((url) => mediaHost(url, base) === AKAMAI);
      const secure = (url) =>
        isSegment(url) && protocol(url, base) === "https:";
      const track = {
        base,
        urls,
        primary: primary[0],
        primaryUrls: primary,
        regular: preferMirror(regular),
        akamai: akamai[0],
        segment: preferMirror(regular.filter(secure)),
        akamaiSegment: akamai.find(secure),
        httpRegular: regular.some((url) => isSegment(url) && !secure(url)),
        httpAkamai: akamai.some((url) => isSegment(url) && !secure(url)),
      };
      const identity = [
        kind,
        index,
        part.cid,
        part.quality,
        item.id,
        item.order,
        item.codecid,
        item.codecs,
        item.bandwidth,
        item.width,
        item.height,
        item.frameRate,
        item.frame_rate,
      ];
      entries.push({ item, fields, identity, track });
    }
    for (const root of [payload, payload?.data, payload?.result]) {
      if (!root) continue;
      for (const part of [root, root.video_info, root.videoInfo]) {
        if (!part) continue;
        const dash = part.dash;
        for (const [kind, list] of [
          ["video", dash?.video],
          ["audio", dash?.audio],
          ["dolby", dash?.dolby?.audio],
          ["flac", dash?.flac?.audio],
          ["durl", part.durl],
        ]) {
          if (!list || (kind === "durl" && !Array.isArray(list))) continue;
          const items = Array.isArray(list) ? list : [list];
          for (let i = 0; i < items.length; i++) {
            try {
              visit(items[i], kind, i, part);
            } catch {
              /* 跳过读取异常的轨道。 */
            }
          }
        }
      }
    }
    return entries;
  }

  // Map 按原始主备顺序保留每台主机的首个完整地址，同类节点保持该顺序。
  function fallbackUrls(track, excluded) {
    const chain = [];
    for (const [host, urls] of groupUrls([track])) {
      if (excluded.has(host)) continue;
      const priority = FALLBACK_ORDER.indexOf(cdnType(host, urls));
      chain.push({ url: urls[0], priority });
    }
    return chain
      .sort((a, b) => a.priority - b.priority)
      .map((item) => item.url);
  }

  function sameField(a, b) {
    return (
      a === b ||
      (Array.isArray(a) &&
        Array.isArray(b) &&
        a.length === b.length &&
        a.every((url, i) => url === b[i]))
    );
  }

  function commitTracks(entries, target) {
    if (!validHost(target)) return false;
    let changed = false;
    for (const { item, fields, track } of entries) {
      function write(key, next) {
        if (sameField(fields[key], next)) return;
        try {
          if (!Reflect.set(item, key, next)) return;
          // setter 可能静默拒写。回退排除项和回写快照都以实际结果为准。
          const value = item[key];
          if (sameField(fields[key], value)) return;
          fields[key] = Array.isArray(value) ? value.slice() : value;
          changed = true;
        } catch {
          /* 只读字段或拒绝赋值的 setter 不影响其他字段。 */
        }
      }
      const excluded = new Set();
      const backupKeys = [];
      for (const [key, value] of Object.entries(fields)) {
        if (key.startsWith("backup")) {
          backupKeys.push(key);
          continue;
        }
        write(key, switchUrl(value, target, track));
        excluded.add(playbackHost(fields[key], track.base));
      }
      if (!backupKeys.length) backupKeys.push("backupUrl");
      const chain = fallbackUrls(track, excluded);
      for (const key of backupKeys) write(key, chain.slice());
    }
    return changed;
  }

  function rewritePlayInfo(payload, target, base = MAIN_URL) {
    const entries = collectTracks(payload, base);
    commitTracks(entries, target);
    return entries.map((entry) => entry.track);
  }

  // 整轮选同一轨道。播放用的第一条 Akamai 备用未必是可测速的分片。
  function selectSample(tracks) {
    return (
      tracks.find((t) => t.segment && t.akamaiSegment) ||
      tracks.find((t) => t.segment) ||
      tracks.find((t) => t.akamaiSegment)
    );
  }

  function sampleFor(tracks, host, track = selectSample(tracks)) {
    if (!track) return "";
    if (host === AKAMAI) return track.akamaiSegment || "";
    return track.segment ? switchUrl(track.segment, host, track) : "";
  }

  const hasHttp = (track) => track.httpRegular || track.httpAkamai;
  const HTTP_SKIP = "仅有 HTTP 样本，已跳过测速";

  function isPlayUrl(url, base) {
    if (!/(?:^|\/)playurl(?:[/?#]|$)/i.test(url)) return false;
    try {
      const { hostname, pathname } = new URL(url, base);
      return (
        /(^|\.)bilibili\.com$/.test(hostname) &&
        /\/playurl(?:\/|$)/i.test(pathname)
      );
    } catch {
      return false;
    }
  }

  function installPlayer(page, state, update) {
    // 历史仅用于精确路由和回写识别。请求发起顺序和导航代次另行决定展示归属。
    const recent = [];
    const base = () => page.document?.baseURI || page.location.href;
    const absolute = (url) => new URL(url, base()).href;
    const isPlayRequest = (url) => isPlayUrl(url, base());
    let order = 0,
      generation = 0,
      current = null;
    let view = locationInfo();
    state.revision = 0;

    function locationInfo() {
      const url = new URL(page.location.href);
      const params = url.searchParams;
      const ids = {};
      for (const key of ["p", "cid", "bvid", "aid"]) {
        if (params.has(key)) ids[key] = params.get(key);
      }
      return { key: JSON.stringify([url.pathname, ids]), ids };
    }

    function notify() {
      try {
        update();
      } catch {
        /* 列表更新失败不能阻断媒体请求。 */
      }
    }

    function activate(record, host = "", confirmed = false) {
      if (confirmed) state.revision++;
      if (!confirmed && current === record && host === state.current) return;
      current = record;
      state.tracks = record?.tracks ?? [];
      state.current = host;
      notify();
    }

    function matchesView(record) {
      const keys = Object.keys(view.ids).filter((key) => record.ids[key]);
      if (keys.some((key) => view.ids[key] !== record.ids[key])) return false;
      if (view.ids.cid) return keys.includes("cid") || null;
      if (view.ids.p) return keys.includes("p") || null;
      return keys.length > 0 || null;
    }

    function navigate() {
      const next = locationInfo();
      if (next.key === view.key) return;
      view = next;
      generation++;
      // 只有可信标识指向新页面时直接采用预取，否则等该记录的精确分段请求。
      const prefetched = recent.find(
        (record) =>
          record.generation === generation - 1 &&
          record.prefetch &&
          matchesView(record) === true,
      );
      if (prefetched) prefetched.generation = generation;
      activate(prefetched ?? null, "", true);
    }

    function begin(url) {
      navigate();
      const params = url && new URL(url, base()).searchParams;
      const ids = {};
      if (params) {
        for (const key of ["p", "cid", "bvid", "aid"]) {
          if (params.has(key)) ids[key] = params.get(key);
        }
      }
      return {
        generation,
        order: ++order,
        ids,
        api: Boolean(url),
        base: base(),
      };
    }

    function snapshot(entries, identity) {
      return JSON.stringify([
        identity,
        entries.map(({ identity, fields }) => [identity, fields]),
      ]);
    }

    function rolesFor(links, key) {
      if (!links.has(key)) links.set(key, { backups: [] });
      return links.get(key);
    }

    function indexLinks(links, entries) {
      for (const { track, fields } of entries) {
        for (const url of track.urls) {
          const key = new URL(url, track.base).href;
          const inChain =
            fields.backupUrl?.includes(url) || fields.backup_url?.includes(url);
          const match = { url, key, track, inChain };
          const primary = track.primaryUrls.includes(url);
          const source = rolesFor(links, key);
          if (primary) source.main ??= match;
          if (!primary || inChain) source.backups.push(match);

          const next = switchUrl(url, state.locked, track);
          if (next === url) continue;
          const alias = rolesFor(links, new URL(next, track.base).href);
          // 旧备用别名仅用于解锁恢复，不能覆盖真实主备地址或参与锁定选路。
          if (primary) alias.main ??= match;
          else alias.restore ??= match;
        }
      }
    }

    function inspect(data, request = begin(), refresh = false) {
      try {
        navigate();
        const entries = collectTracks(data, request.base);
        if (!entries.length) return false;
        const root = data.data ?? data.result ?? data;
        const identity = [root.cid, root.bvid, root.aid, root.p];
        const input = snapshot(entries, identity);
        // 独立接口响应始终按新来源登记。只复用唯一匹配整套轨道及主备字段的回写。
        if (!request.api && !refresh) {
          const copies = recent.filter(
            (r) =>
              r.output === input &&
              new URL(r.base).protocol === new URL(request.base).protocol &&
              (r.generation === generation || r.received === generation),
          );
          const source = copies[0];
          if (
            source &&
            copies.every(
              (r) =>
                r.input === source.input &&
                JSON.stringify(r.ids) === JSON.stringify(source.ids),
            )
          ) {
            if (
              source.changed ||
              source.generation !== generation ||
              source.order < current?.order
            )
              return false;
          }
        }
        const ids = { ...request.ids };
        for (const key of ["cid", "bvid", "aid", "p"]) {
          if (root[key] != null) ids[key] = String(root[key]);
        }
        const tracks = entries.map((entry) => entry.track);
        const record = {
          ...request,
          ids,
          input,
          tracks,
          links: new Map(),
          received: generation,
        };
        const samePage = request.generation === generation;
        const newer = !current || request.order >= current.order;
        const matches = matchesView(record);
        const newContent =
          current &&
          ["cid", "bvid", "aid", "p"].some(
            (key) =>
              current.ids[key] && ids[key] && current.ids[key] !== ids[key],
          );
        record.prefetch =
          samePage && newer && (matches === false || Boolean(current));
        // 先登记再逐字段提交。已登记的只读轨道仍能通过请求层选路。
        const index = recent.findIndex((r) => r.order <= record.order);
        recent.splice(index < 0 ? recent.length : index, 0, record);
        if (recent.length > 6) recent.pop();
        if (!recent.includes(record)) return false;
        record.changed = commitTracks(entries, state.locked);
        indexLinks(record.links, entries);
        record.output = record.changed ? snapshot(entries, identity) : input;
        const pending =
          request.api && (newContent || current?.used) && matches !== true;
        if (samePage && newer && matches !== false && !pending) {
          activate(record, "", Boolean(newContent));
        } else if (
          !samePage &&
          !current &&
          matches === true &&
          request.generation === generation - 1
        ) {
          record.generation = generation;
          activate(record);
        }
        return record.changed;
      } catch {
        return false;
      }
    }

    function inspectText(text, request) {
      try {
        const data = JSON.parse(text);
        return inspect(data, request) ? JSON.stringify(data) : text;
      } catch {
        return text;
      }
    }

    function route(url, rebuild = (value) => value) {
      if (!playbackHost(url, base())) return url;
      navigate();
      const key = absolute(url);
      for (const record of recent) {
        const roles = record.links.get(key);
        if (!roles) continue;
        const { main, backups, restore } = roles;
        // 原主地址也可能排入回退链。看到该轨改写后的主请求前，优先按缓存的
        // 原主地址选路；之后允许播放器回退，包括同一备用上的后续 Range。
        const fallback =
          state.locked &&
          backups.find((b) => b.inChain && b.track.requestedLock === state.locked);
        const match =
          fallback || main || backups[0] || (!state.locked && restore);
        if (!match) continue;
        const useMain = main && !fallback;
        let next = url;
        if (useMain) next = switchUrl(match.url, state.locked, match.track);
        else if (match === restore) next = match.url;
        const routed = absolute(next);
        const send = routed === key ? url : rebuild(next);
        if (!send) return url;
        if (state.locked && useMain) {
          if (key !== match.key) match.track.requestedLock = state.locked;
          if (routed !== key) rolesFor(record.links, routed).main ??= match;
        }
        match.track.current = playbackHost(next, match.track.base);
        if (
          !current &&
          record.prefetch &&
          record.generation === generation - 1 &&
          matchesView(record) !== false
        )
          record.generation = generation;
        if (
          record.generation === generation &&
          (record === current ||
            (record.prefetch &&
              matchesView(record) !== false &&
              (!current || record.order > current.order)))
        ) {
          record.used = true;
          record.prefetch = false;
          activate(record, match.track.current, record !== current);
        }
        return send;
      }
      return url;
    }

    function rebuildRequest(input, next) {
      if (
        typeof input === "string" ||
        Object.prototype.toString.call(input) === "[object URL]"
      )
        return next;
      try {
        // 不依赖跨窗口 instanceof。原请求作为 RequestInit，显式 init 仍交给原生 fetch。
        if (
          Object.prototype.toString.call(input) !== "[object Request]" ||
          input.method !== "GET" ||
          input.body ||
          !input.signal ||
          !input.headers
        )
          return null;
        const copy = new page.Request(absolute(next), input);
        if (
          copy.url !== absolute(next) ||
          !copy.signal ||
          copy.signal.aborted !== input.signal.aborted ||
          [
            "method",
            "credentials",
            "cache",
            "mode",
            "redirect",
            "referrer",
            "referrerPolicy",
            "integrity",
            "keepalive",
          ].some((key) => copy[key] !== input[key])
        )
          return null;
        for (const [name, value] of input.headers) {
          if (copy.headers.get(name) !== value) return null;
        }
        return copy;
      } catch {
        return null;
      }
    }

    // 保留原生 Response、响应头和流的消费语义，仅处理播放接口的 JSON 读取。
    function wrapResponse(response, request) {
      if (!Object.isExtensible(response)) return response;
      const { json, text, clone } = response;
      response.json = async function () {
        const data = await json.call(this);
        inspect(data, request);
        return data;
      };
      response.text = async function () {
        return inspectText(await text.call(this), request);
      };
      response.clone = function () {
        return wrapResponse(clone.call(this), request);
      };
      return response;
    }

    const proto = page.XMLHttpRequest.prototype;
    const originalFetch = page.fetch;
    const open = proto.open;
    for (const [owner, key] of [
      [page, "fetch"],
      [proto, "open"],
    ]) {
      const descriptor = Object.getOwnPropertyDescriptor(owner, key);
      if (
        typeof owner[key] !== "function" ||
        (descriptor && !descriptor.writable) ||
        (!descriptor && !Object.isExtensible(owner))
      )
        throw new Error("播放器方法不可写");
    }
    page.fetch = function (input, init) {
      const url =
        typeof input === "string" ? input : (input?.url ?? String(input));
      if (isPlayRequest(url)) {
        const request = begin(url);
        return originalFetch
          .call(this, input, init)
          .then((response) => wrapResponse(response, request));
      }
      if ((init?.method ?? input?.method ?? "GET").toUpperCase() === "GET") {
        const next = route(url, (value) => rebuildRequest(input, value));
        if (next !== url) input = next;
      }
      return originalFetch.call(this, input, init);
    };

    const responses = new WeakMap();
    proto.open = function (method, url, ...rest) {
      responses.delete(this);
      if (isPlayRequest(String(url)))
        responses.set(this, { request: begin(String(url)) });
      else if (String(method).toUpperCase() === "GET") url = route(String(url));
      return open.call(this, method, url, ...rest);
    };
    for (const key of ["response", "responseText"]) {
      const descriptor = Object.getOwnPropertyDescriptor(proto, key);
      if (!descriptor?.configurable || !descriptor.get) continue;
      Object.defineProperty(proto, key, {
        ...descriptor,
        get() {
          const raw = descriptor.get.call(this);
          const record = responses.get(this);
          if (!record || this.readyState !== 4) return raw;
          if ("value" in record) return record.value;
          if (this.responseType === "json") {
            inspect(raw, record.request);
            record.value = raw;
          } else if (typeof raw === "string") {
            record.value = inspectText(raw, record.request);
          } else return raw;
          return record.value;
        },
      });
    }

    const prior = Object.getOwnPropertyDescriptor(page, "__playinfo__");
    let initial = page.__playinfo__;
    let initialRequest;
    if (!prior || (prior.configurable && prior.writable)) {
      Object.defineProperty(page, "__playinfo__", {
        configurable: true,
        enumerable: true,
        get: () => initial,
        set(value) {
          initial = value;
          initialRequest = begin();
          inspect(value, initialRequest);
        },
      });
    }
    if (initial) {
      initialRequest = begin();
      inspect(initial, initialRequest);
    }
    return {
      fetch: originalFetch.bind(page),
      navigate,
      setLock(host) {
        state.locked = host;
        for (const record of recent)
          for (const track of record.tracks) track.requestedLock = "";
      },
      refresh() {
        if (initialRequest) inspect(initial, initialRequest, true);
      },
    };
  }

  let sequence = 0;
  function freshUrl(url) {
    // 仅对测速副本追加参数，不重新编码已有签名，也不修改 Akamai 的备用地址。
    const base = url.split("#", 1)[0];
    if (mediaHost(base) === AKAMAI) return base;
    return (
      base +
      (base.includes("?") ? "&" : "?") +
      "_cdn_test=" +
      Date.now() +
      "-" +
      ++sequence
    );
  }

  function checkRange(header, length) {
    if (!header) return { reason: "无法读取 Content-Range" };
    const match = /^bytes\s+(\d+)-(\d+)\/(\d+)$/i.exec(header.trim());
    if (!match) return { reason: "Content-Range 格式错误" };
    const [start, end, total] = match.slice(1).map(Number);
    // 仅当资源本身不足一份样本时，才接受提前到达文件末尾的响应。
    if (
      !Number.isSafeInteger(total) ||
      total < 1 ||
      start !== 0 ||
      end !== Math.min(SAMPLE_SIZE, total) - 1
    ) {
      return { reason: "Content-Range 与请求不符" };
    }
    const size = end - start + 1;
    if (length != null && Number(length) !== size)
      return { reason: "响应长度声明不符" };
    return { size };
  }

  // 两种请求都从发出请求计到读完响应，避免进度回调滞后把下载耗时压到几毫秒。
  function measure(
    url,
    method,
    { fetch, gm, signal, now = () => performance.now(), timeout = 8000 },
  ) {
    return new Promise((resolve) => {
      const headers = { Range: `bytes=0-${SAMPLE_SIZE - 1}` };
      const start = now();
      let firstByte,
        stop,
        finished = false;
      const cancel = () => fail("已取消");
      const timer = setTimeout(() => fail("超时"), timeout);

      function finish(result) {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
        resolve({ method, ...result });
        if (!result.ok) stop?.();
      }

      function fail(reason) {
        finish({ ok: false, reason });
      }

      function received(status) {
        if (status === 206) firstByte ??= now();
        else if (status === 200) fail("未支持 Range");
        else fail(status ? `HTTP ${status}` : "网络错误");
      }

      function complete(bytes, expected) {
        if (finished) return;
        if (!bytes) return fail("空响应");
        if (bytes !== expected.size) return fail("实收字节数不符");
        const elapsed = now() - start;
        if (elapsed < 10) return fail("耗时过短，无法可靠估速");
        finish({
          ok: true,
          bytes,
          elapsed,
          mbps: bytes / elapsed / 1000,
          ttfb: firstByte === undefined ? null : Math.round(firstByte - start),
        });
      }

      if (signal?.aborted) return cancel();
      signal?.addEventListener("abort", cancel, { once: true });
      if (method === "Fetch") {
        const controller = new AbortController();
        stop = () => controller.abort();
        (async () => {
          const res = await fetch(url, {
            headers,
            signal: controller.signal,
            cache: "no-store",
            credentials: "omit",
          });
          if (finished) return;
          received(res.status);
          if (finished) return;
          const expected = checkRange(
            res.headers?.get("content-range"),
            res.headers?.get("content-length"),
          );
          if (expected.reason) return fail(expected.reason);
          if (!res.body?.getReader)
            return complete((await res.arrayBuffer()).byteLength, expected);
          // 即使服务端未给出长度，收到超量数据也立即中止，不缓存完整响应体。
          const reader = res.body.getReader();
          let bytes = 0;
          while (!finished) {
            const { done, value } = await reader.read();
            if (done) return complete(bytes, expected);
            bytes += value.byteLength;
            if (bytes > expected.size) return fail("响应超出范围");
          }
        })().catch(() => fail("网络或跨域错误"));
      } else {
        try {
          const request = gm({
            method: "GET",
            url,
            anonymous: true,
            timeout,
            responseType: "arraybuffer",
            headers: {
              ...headers,
              Referer: MAIN_URL,
              "Cache-Control": "no-cache, no-store",
            },
            onreadystatechange(res) {
              if (res.readyState >= 2 && res.readyState < 4 && res.status)
                received(res.status);
            },
            onprogress(res) {
              if (res.loaded > SAMPLE_SIZE) fail("响应超出范围");
              else if (res.loaded && res.loaded < res.total)
                firstByte ??= now();
            },
            onload(res) {
              if (res.status !== 206) return received(res.status);
              const raw = res.responseHeaders || "";
              const expected = checkRange(
                /^content-range:[ \t]*(.*)$/im.exec(raw)?.[1],
                /^content-length:[ \t]*(.*)$/im.exec(raw)?.[1],
              );
              if (expected.reason) return fail(expected.reason);
              complete(res.response?.byteLength, expected);
            },
            onerror: () => fail("网络错误或未授权"),
            ontimeout: () => fail("超时"),
            onabort: cancel,
          });
          stop = () => request?.abort?.();
        } catch {
          fail("请求不可用");
        }
      }
    });
  }

  async function probe(url, options) {
    if (!/^https:\/\//i.test(url)) return { ok: false, reason: HTTP_SKIP };
    const result = await measure(freshUrl(url), "Fetch", options);
    // 只有网络错误或跨域拿不到响应头时才降级，已收到的 HTTP 错误直接报告。
    const retry = ["网络或跨域错误", "无法读取 Content-Range"].includes(
      result.reason,
    );
    if (
      !retry ||
      !options.gm ||
      options.signal?.aborted ||
      options.active?.() === false
    )
      return result;
    const fallback = await measure(freshUrl(url), "GM", options);
    return { ...fallback, fallback: result.reason };
  }

  // 只按改写前的主备地址归组，同一主机的所有 os 参数共同决定类型。
  function groupUrls(tracks) {
    const grouped = new Map();
    for (const track of tracks) {
      for (const url of track.urls) {
        const host = playbackHost(url, track.base);
        if (!host) continue;
        if (!grouped.has(host)) grouped.set(host, []);
        grouped.get(host).push(url);
      }
    }
    return grouped;
  }

  function videoHosts(tracks) {
    return new Map(
      [...groupUrls(tracks)].map(([host, urls]) => [host, cdnType(host, urls)]),
    );
  }

  function candidates(state, observed = videoHosts(state.tracks)) {
    const others = new Set(observed.keys());
    if (validHost(state.locked)) others.add(state.locked);
    return HOSTS.concat(
      [...others]
        .filter((host) => validHost(host) && !BUILTIN.has(host))
        .sort(),
    );
  }

  function rank(hosts, results) {
    const score = (r) => (r?.ok ? r.mbps : r ? -1 : 0);
    return hosts
      .slice()
      .sort(
        (a, b) =>
          score(results[b]) - score(results[a]) ||
          (results[a]?.ttfb ?? Infinity) - (results[b]?.ttfb ?? Infinity),
      );
  }

  function formatSize(bytes) {
    return bytes < MIB
      ? Math.ceil(bytes / 1024) + " KiB"
      : +(bytes / MIB).toFixed(2) + " MiB";
  }

  async function benchmark(hosts, tracks, options, report) {
    const track = selectSample(tracks);
    const active = () =>
      !options.signal.aborted && options.active?.() !== false;
    for (const host of hosts) {
      if (!active()) break;
      const url = sampleFor(tracks, host, track);
      if (!url) {
        let reason = host === AKAMAI ? "无 Akamai 备用地址" : "无普通分片";
        const http = host === AKAMAI ? track?.httpAkamai : track?.httpRegular;
        if (http || (!track && tracks.some(hasHttp))) reason = HTTP_SKIP;
        else if (track && (host !== AKAMAI || tracks.some((t) => t.akamai)))
          reason = "本轨无可比样本";
        report(host, { ok: false, reason });
        continue;
      }
      const result = await probe(
        url.startsWith("//") ? "https:" + url : url,
        options,
      );
      if (active()) report(host, result);
    }
  }

  function validSpeedResult(result) {
    if (!result || typeof result !== "object" || Array.isArray(result))
      return false;
    const { ok, method, fallback, ttfb, mbps, bytes, elapsed } = result;
    if (method != null && typeof method !== "string") return false;
    if (fallback != null && typeof fallback !== "string") return false;
    if (ttfb != null && (!Number.isFinite(ttfb) || ttfb < 0)) return false;
    if (ok === false) return typeof result.reason === "string";
    return (
      ok === true &&
      Number.isFinite(mbps) &&
      mbps > 0 &&
      Number.isSafeInteger(bytes) &&
      bytes > 0 &&
      bytes <= SAMPLE_SIZE &&
      Number.isFinite(elapsed) &&
      elapsed > 0
    );
  }

  function readSpeedCache() {
    let cache;
    try {
      cache = GM_getValue("speedCache", null);
    } catch {
      // 读取失败时不覆盖原值，保留手动重置入口。
      return { results: {}, savedAt: null };
    }
    if (cache?.version !== CACHE_VERSION) return null;
    const results = {};
    if (
      cache.results &&
      typeof cache.results === "object" &&
      !Array.isArray(cache.results)
    ) {
      for (const [host, result] of Object.entries(cache.results)) {
        if (validHost(host) && validSpeedResult(result)) results[host] = result;
      }
    }
    const time = cache.savedAt;
    const savedAt =
      Object.keys(results).length &&
      Number.isSafeInteger(time) &&
      time > 0 &&
      Number.isFinite(new Date(time).getTime())
        ? time
        : null;
    // 即使全部记录损坏，仍允许用户手动清除这份同版本缓存。
    return { results, savedAt };
  }

  function warn(message) {
    try {
      unsafeWindow.alert(message);
    } catch {
      /* 部分嵌入页禁止弹出提示。 */
    }
  }

  function registerMenus(state, player, setup) {
    let cache = readSpeedCache();
    let results = cache?.results ?? {};
    let savedAt = cache?.savedAt ?? null;
    let dialog = null;
    let running = null;
    let message = "";

    if (!setup.styled)
      GM_addStyle(`
      #bili-cdn-list { position:fixed; inset:0; margin:auto; box-sizing:border-box; padding:18px;
        width:min(540px, 94vw); max-height:86vh; overflow:auto; border:none; border-radius:14px;
        background:white; color:#172b3e; font:14px/1.5 system-ui,sans-serif; text-align:left;
        box-shadow:0 12px 42px #172b3e44; color-scheme:light }
      #bili-cdn-list::backdrop { background:#10203055 }
      #bili-cdn-list header { display:flex; align-items:center; flex-wrap:wrap; gap:10px }
      #bili-cdn-list strong { flex:1; font-size:17px }
      #bili-cdn-list button { cursor:pointer; font:inherit; padding:5px 10px; white-space:nowrap;
        border:none; border-radius:7px; color:#065b77; background:#e7f6fb }
      #bili-cdn-list button:enabled:hover { background:#005d7e; color:white }
      #bili-cdn-list button:disabled { opacity:.6; cursor:default }
      #bili-cdn-list [hidden] { display:none !important }
      #bili-cdn-list p { margin:8px 0; overflow-wrap:anywhere }
      #bili-cdn-list .scroll { max-height:52vh; overflow:auto; overscroll-behavior:contain }
      #bili-cdn-list table { width:100%; border-collapse:collapse; font:inherit; font-variant-numeric:tabular-nums }
      #bili-cdn-list :is(th,td) { text-align:right; padding:7px 4px; border-bottom:1px solid #edf1f5 }
      #bili-cdn-list :is(th,td):first-child { text-align:left; overflow-wrap:anywhere; width:56% }
      #bili-cdn-list th { position:sticky; top:0; background:#f4f8fa; font-size:12px }
      #bili-cdn-list small, #bili-cdn-list .status { font-size:12px; color:#526678 }
      #bili-cdn-list small { display:flex; align-items:center; flex-wrap:wrap; gap:2px 8px; margin-top:3px }
      #bili-cdn-list :is(.cdn-source,.cdn-type) { padding:1px 6px; border-radius:5px; white-space:nowrap;
        font-weight:500; background:#edf2f7; color:#435b71 }
      #bili-cdn-list .cdn-source.cdn-video { background:#dbf6ee; color:#086451 }
      #bili-cdn-list .cdn-source.cdn-saved { background:#fff1d9; color:#85510b }
      #bili-cdn-list .cdn-type.cdn-pcdn { background:#ffe3df; color:#a32216; font-weight:600 }
      #bili-cdn-list tr.selected { background:#e6f8ff }
      #bili-cdn-list .failed { color:#aa4319 }
    `);

    setup.styled = true;

    function lock(host) {
      player.setLock(host);
      GM_setValue("lockedHost", host);
      message = host
        ? "已锁定，切换清晰度或刷新可重新取流。"
        : "已恢复默认，刷新可重新获取原始地址。";
      render();
    }

    function sourceBadge(host, fromVideo) {
      const builtIn = BUILTIN.has(host);
      const badge = document.createElement("span");
      badge.className = "cdn-source";
      if (fromVideo) {
        badge.className += " cdn-video";
        badge.textContent = builtIn ? "内置 · 当前视频" : "当前视频";
        badge.title = "来自当前视频的原始播放地址（含备用地址）";
      } else if (builtIn) {
        badge.textContent = "内置";
      } else {
        badge.className += " cdn-saved";
        badge.textContent = "历史锁定";
      }
      return badge;
    }

    function addRow(body, host, observedType, view) {
      const result = results[host];
      const selected = host === state.locked;
      const row = body.insertRow();
      if (selected) row.className = "selected";
      const name = row.insertCell();
      name.textContent = host;
      const meta = document.createElement("small");
      const provider = document.createElement("span");
      provider.textContent = BUILTIN.get(host) || "其他";
      const type = document.createElement("span");
      type.textContent = observedType ?? cdnType(host);
      type.className =
        type.textContent.endsWith("PCDN") ? "cdn-type cdn-pcdn" : "cdn-type";
      const note = document.createElement("span");
      const info = [];
      if (host === view.current) info.push("最近请求");
      if (host === AKAMAI) info.push("仅限备用地址");
      if (result?.method) info.push(result.method);
      if (result?.fallback) info.push(`Fetch ${result.fallback}，已降级`);
      if (result?.ok) {
        info.push(
          formatSize(result.bytes),
          `${Math.round(result.elapsed)} ms`,
          `${(result.mbps * 8).toFixed(1)} Mb/s`,
        );
      } else if (result) {
        note.className = "failed";
        info.push(result.reason);
      } else info.push("未测速");
      note.textContent = info.join(" · ");
      meta.append(
        sourceBadge(host, Boolean(observedType)),
        provider,
        type,
        note,
      );
      name.append(meta);
      row.insertCell().textContent = result?.ttfb ?? "—";
      row.insertCell().textContent = result?.ok ? result.mbps.toFixed(2) : "—";
      const button = document.createElement("button");
      button.textContent = selected ? "已锁定" : "锁定";
      button.setAttribute("aria-label", button.textContent + " " + host);
      button.disabled =
        selected || (host === AKAMAI && !view.tracks.some((t) => t.akamai));
      button.onclick = () => {
        lock(host);
        dialog?.querySelector(".close").focus?.();
      };
      row.insertCell().append(button);
    }

    function availability(tracks) {
      const primary = tracks.filter((t) => t.primary);
      if (!state.locked) return "";
      if (!primary.length) return "等待主流，尚未确认可改写。";
      const ready = primary.filter(
        (t) =>
          playbackHost(switchUrl(t.primary, state.locked, t), t.base) ===
          state.locked,
      );
      if (ready.length === primary.length)
        return "主流可指向所选节点，是否回退由播放器决定。";
      const reason =
        state.locked === AKAMAI
          ? "无可用的同轨 Akamai 备用"
          : "无可用的同轨普通模板";
      return (ready.length ? "部分主流" : "主流") + reason + "，保留原地址。";
    }

    function render() {
      if (!dialog) return;
      const view = running ?? state;
      const observed = running?.observed ?? videoHosts(view.tracks);
      const first = view.tracks[0];
      const source = playbackHost(first?.primary, first?.base);
      const current = view.current
        ? `最近请求 ${view.current}`
        : source
          ? `原始节点 ${source}（${observed.get(source)}）`
          : "等待播放地址";
      dialog.querySelector(".summary").textContent =
        current +
        " · " +
        (state.locked ? "已选锁定 " + state.locked : "跟随播放器");
      const ordered = candidates(state, observed);
      const count = Object.keys(results).length;
      const hosts = running
        ? running.hosts
        : count
          ? rank(ordered, results)
          : ordered;
      const time = savedAt
        ? "上次测速 " + new Date(savedAt).toLocaleString() + "（共享缓存） · "
        : "";
      const sample = selectSample(view.tracks);
      const unavailable = view.tracks.some(hasHttp)
        ? HTTP_SKIP
        : "暂无 .m4s 样本，请播放视频或切换清晰度。";
      const progress = running
        ? "已测 " + count + " / " + hosts.length + " · 关闭列表将取消测速"
        : sample
          ? message || "可从脚本菜单开始测速。"
          : unavailable;
      dialog.querySelector(".status").textContent =
        time + availability(view.tracks) + progress;
      dialog.querySelector(".cancel").hidden = !running;
      dialog.querySelector(".reset").disabled = !running && !cache && !count;
      const body = dialog.querySelector("tbody");
      body.replaceChildren();
      hosts.forEach((host) => addRow(body, host, observed.get(host), view));
    }

    function cancel(discard = false) {
      if (!running) return;
      running.controller.abort();
      running = null;
      if (!discard && Object.keys(results).length) {
        message = "已取消，保留本次已测结果。";
      } else {
        results = cache?.results ?? {};
        savedAt = cache?.savedAt ?? null;
        message = "已取消，本轮尚无测速结果。";
      }
      render();
    }

    function resetResults() {
      if (running) {
        running.controller.abort();
        running = null;
      }
      results = {};
      savedAt = null;
      cache = null;
      GM_deleteValue("speedCache");
      message = "已重置测速数据，已恢复默认顺序。";
      render();
    }

    function cleanup(node) {
      if (dialog !== node) return;
      dialog = null;
      cancel();
      if (node.parentNode || node.parent) node.remove();
    }

    function show(node) {
      if (
        !document.body ||
        typeof node.showModal !== "function" ||
        typeof node.close !== "function"
      ) {
        throw new Error("无法创建对话框");
      }
      node.id = "bili-cdn-list";
      node.setAttribute("aria-label", "视频 CDN 列表");
      node.innerHTML = `
        <header><strong>视频 CDN</strong><button class="reset">重置测速数据</button>
          <button class="cancel">取消测速</button><button class="close">关闭</button></header>
        <p class="summary"></p><p class="status" role="status"></p>
        <div class="scroll"><table>
          <thead><tr><th>节点 / 状态</th><th>延迟<br>ms</th><th>下载<br>MB/s</th><th>操作</th></tr></thead>
          <tbody></tbody>
        </table></div>`;
      const close = node.querySelector(".close");
      close.setAttribute("autofocus", "");
      node.querySelector(".reset").onclick = resetResults;
      node.querySelector(".cancel").onclick = () => cancel();
      // 显式接管 Esc，确认关闭时同步中止。原生 close 事件可能晚于下一次打开。
      close.onclick = () => {
        if (dialog !== node) return;
        cancel();
        node.close();
        cleanup(node);
      };
      node.oncancel = (event) => {
        if (event.defaultPrevented) return;
        event.preventDefault();
        close.onclick();
      };
      node.onclose = () => cleanup(node);
      document.body.append(node);
      render();
      node.showModal();
      if (!node.open) throw new Error("对话框未打开");
      close.focus?.();
    }

    function openList() {
      if (dialog?.open) return true;
      if (dialog) cleanup(dialog);
      try {
        dialog = document.createElement("dialog");
        show(dialog);
        return true;
      } catch {
        if (dialog) cleanup(dialog);
        warn(
          "无法打开 CDN 列表，请等待页面加载完成，或使用支持原生对话框的浏览器。",
        );
        return false;
      }
    }

    async function startTest() {
      if (!openList() || running) return;
      player.navigate();
      if (!selectSample(state.tracks)) {
        message = "";
        return render();
      }
      const controller = new AbortController();
      const observed = videoHosts(state.tracks);
      const hosts = candidates(state, observed);
      const batch = {
        controller,
        hosts,
        observed,
        tracks: state.tracks,
        current: state.current,
        revision: state.revision,
        dialog,
      };
      const active = () =>
        running === batch &&
        !controller.signal.aborted &&
        dialog === batch.dialog &&
        dialog.open &&
        dialog.isConnected !== false &&
        batch.revision === state.revision;
      running = batch;
      results = {};
      savedAt = null;
      render();
      await benchmark(
        hosts,
        batch.tracks,
        {
          fetch: player.fetch,
          gm:
            typeof GM_xmlhttpRequest === "function" ? GM_xmlhttpRequest : null,
          signal: controller.signal,
          active,
        },
        (host, result) => {
          if (!active()) return;
          results[host] = result;
          render();
        },
      );
      player.navigate();
      if (!active() || batch.tracks !== state.tracks) {
        if (running === batch) cancel(batch.tracks !== state.tracks);
        return;
      }
      running = null;
      savedAt = Date.now();
      cache = { version: CACHE_VERSION, savedAt, results };
      GM_setValue("speedCache", cache);
      const completed = Object.values(results);
      message = completed.some((r) => r.ok)
        ? "已按下载速度排序。"
        : "本轮无成功结果，" +
          (completed.find((r) => r.method)?.reason ??
            completed[0]?.reason ??
            "请检查分片") +
          "。";
      render();
    }

    let lastTracks = state.tracks;
    function update() {
      if (
        running &&
        (state.revision !== running.revision ||
          (state.current && state.tracks !== running.tracks))
      )
        cancel(true);
      if (lastTracks !== state.tracks) {
        lastTracks = state.tracks;
        message = "";
      }
      render();
    }
    // 注册部分成功时，重试仅补齐缺少的入口。已经注册的回调继续使用同一份界面状态。
    const commands = [
      ["打开 CDN 列表与结果", openList],
      ["开始 CDN 测速", startTest],
      ["恢复默认 CDN", () => lock("")],
    ];
    return {
      update,
      register() {
        while (setup.count < commands.length) {
          GM_registerMenuCommand(...commands[setup.count]);
          setup.count++;
        }
        window.addEventListener("urlchange", player.navigate);
      },
    };
  }

  // 测试直接加载交付文件，浏览器内不向页面暴露脚本接口。
  if (typeof window === "undefined" && typeof module !== "undefined") {
    module.exports = {
      AKAMAI,
      HOSTS,
      mediaHost,
      cdnType,
      switchUrl,
      rewritePlayInfo,
      sampleFor,
      isPlayUrl,
      installPlayer,
      probe,
      candidates,
      rank,
      benchmark,
    };
    return;
  }

  // 每个框架只挂接一次。授权或 UI 阶段失败时，下一次注入从失败处继续。
  const page = unsafeWindow;
  const installed = Symbol.for("bilibili-cdn-switcher.installed");
  const setup = page[installed] ?? {
    state: { locked: "", current: "", tracks: [] },
    count: 0,
  };
  if (setup === true || setup.busy) return;
  if (!page[installed])
    Object.defineProperty(page, installed, {
      value: setup,
      configurable: true,
    });
  setup.busy = true;
  try {
    const { state } = setup;
    setup.player ??= installPlayer(page, state, () => setup.ui?.update());
    if (typeof CAT_scriptLoaded === "function") await CAT_scriptLoaded();
    if (!setup.authorized) {
      const saved = GM_getValue("lockedHost", "");
      if (validHost(saved)) {
        setup.player.setLock(saved);
        setup.player.refresh();
      }
      setup.authorized = true;
    }
    if (page.self === page.top) {
      if (!document.body && document.readyState === "loading") {
        await new Promise((resolve) =>
          document.addEventListener("DOMContentLoaded", resolve, {
            once: true,
          }),
        );
      }
      if (!document.body) throw new Error("页面未就绪");
      setup.ui ??= registerMenus(state, setup.player, setup);
      setup.ui.register();
    }
    // 成功后页面只保留布尔标记，不对外保留初始化状态。
    Object.defineProperty(page, installed, {
      value: true,
      configurable: false,
    });
  } catch {
    if (page.self === page.top)
      warn("CDN 脚本初始化未完成，请检查脚本授权，重新运行或刷新页面。");
  } finally {
    setup.busy = false;
  }
})();
