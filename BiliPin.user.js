// ==UserScript==
// @name         BiliPin
// @namespace    BiliPin
// @version      1.5.5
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
  // 声明顺序决定默认分组。海外组排在最后，分别标注实际厂商。
  const BUILTIN = new Map();
  for (const [vendor, hosts] of [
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
    ["Akamai", [AKAMAI]],
    ["阿里云", mirrors("aliov")],
    ["百度云", mirrors("bdov")],
    ["腾讯云", mirrors("cosov")],
    ["华为云", mirrors("hwov")],
  ]) {
    for (const host of hosts.sort())
      BUILTIN.set(host, { type: "商业CDN", vendor });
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

  const isSegment = (url) =>
    url && !RESOURCE_URL.test(url) && /\.m4s$/i.test(url.split(/[?#]/, 1)[0]);
  const PRIORITY = {
    商业CDN: 0,
    海外CDN: 0,
    BCache: 1,
    ESTG: 2,
    MCDN: 3,
    未知: 3,
  };
  const eligible = (node) => node && PRIORITY[node.type] < PRIORITY.MCDN;
  const MCDN = { type: "MCDN", vendor: "" };
  const VENDORS = [
    ["ali", "阿里云"],
    ["cos", "腾讯云"],
    ["hw", "华为云"],
    ["bd", "百度云"],
  ];
  const ESTG_VENDORS = new Map([
    ["estgoss", "阿里云"],
    ["estgcos", "腾讯云"],
    ["estgobs", "华为云"],
    ["estgbos", "百度云"],
  ]);

  function cdnInfo(host, url, resources) {
    if (resources?.has(host) || RESOURCE_URL.test(url)) return MCDN;
    const builtin = BUILTIN.get(host.toLowerCase());
    if (builtin) return builtin;
    const os =
      url && new URL(url, MAIN_URL).searchParams.get("os")?.toLowerCase();
    if (os) {
      for (const [prefix, vendor] of VENDORS)
        if (os.startsWith(prefix + "ov")) return { type: "海外CDN", vendor };
      if (os.startsWith("akam")) return { type: "海外CDN", vendor: "Akamai" };
      if (os.startsWith("estg"))
        return { type: "ESTG", vendor: ESTG_VENDORS.get(os) ?? "未知" };
      if (os === "bcache") return { type: "BCache", vendor: "" };
      if (os === "mcdn") return MCDN;
      for (const [prefix, vendor] of VENDORS)
        if (os.startsWith(prefix)) return { type: "商业CDN", vendor };
    }
    return { type: "未知", vendor: "" };
  }

  function nodeLabel({ type, vendor }) {
    return vendor ? type + " · " + vendor : type;
  }

  // 路径证据覆盖整份原始播放数据。必须在按 Host 去重和选取主流、样本之前收集。
  function resourceHosts(tracks) {
    const resources = new Set();
    for (const { urls, base } of tracks) {
      for (const url of urls) {
        if (!RESOURCE_URL.test(url)) continue;
        const host = playbackHost(url, base);
        if (host) resources.add(host);
      }
    }
    return resources;
  }

  // 路径只改变分类。每轨仍保留各 Host 首次出现的完整地址和下发顺序。
  function trackHosts(urls, base, resources) {
    const nodes = new Map();
    for (const url of urls) {
      const host = playbackHost(url, base);
      if (host && !nodes.has(host))
        nodes.set(host, { ...cdnInfo(host, url, resources), url });
    }
    return nodes;
  }

  // 原始节点已经考虑内置分类与路径冲突。只有未下发的内置节点才需要兜底。
  function nodeFor(host, observed, track) {
    return (
      track?.nodes.get(host) ??
      observed?.get(host) ??
      cdnInfo(host, undefined, track?.resources)
    );
  }

  function lockTarget(host, observed, track) {
    return validHost(host) && eligible(nodeFor(host, observed, track))
      ? host
      : "";
  }

  function withHost(url, host) {
    return url.replace(/^((?:https?:)?\/\/)[^/]+/i, "$1" + host);
  }

  function switchUrl(url, target, track, observed) {
    const from = playbackHost(url, track?.base);
    if (!from || from === target || !lockTarget(target, observed, track))
      return url;
    if (track && !track.preferred) return url;
    // Akamai 只用同轨备用地址。命中特殊路径的 Host 也不能提供普通模板。
    if (target === AKAMAI) return track?.akamai || url;
    if (
      track?.resources.has(from) ||
      RESOURCE_URL.test(url) ||
      !validHost(from) ||
      from === AKAMAI
    ) {
      if (!track?.regular) return url;
      url = track.regular;
    }
    return withHost(url, target);
  }

  function mainUrl(url, target, track, observed) {
    const host = playbackHost(url, track.base);
    if (!track.preferred || !host) return url;
    const next = switchUrl(url, target, track, observed);
    if (next !== url || eligible(track.nodes.get(host))) return next;
    // MCDN 或未知主流无法应用锁定时，提升同轨首选的完整地址。
    return track.preferred;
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
      const track = {
        base,
        urls,
        primary: primary[0],
        primaryUrls: primary,
        backupUrls: backups,
        original: Object.fromEntries(keys.map((key) => [key, fields[key]])),
      };
      track.identity = {
        kind,
        index,
        cid: part.cid,
        quality: part.quality,
        id: item.id,
        order: item.order,
        codecid: item.codecid,
        codecs: item.codecs,
        bandwidth: item.bandwidth,
        width: item.width,
        height: item.height,
        frameRate: item.frameRate,
        frame_rate: item.frame_rate,
      };
      entries.push({ item, fields, track });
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
    const resources = resourceHosts(entries.map(({ track }) => track));
    for (const { track } of entries) prepareTrack(track, resources);
    return entries;
  }

  function prepareTrack(track, resources) {
    const { urls, base, backupUrls } = track;
    const nodes = trackHosts(urls, base, resources);
    const priority = (host) => PRIORITY[nodes.get(host).type];
    // 稳定排序让商业与海外、MCDN 与未知分别保持原始下发顺序。
    const ordered = [...nodes.keys()].sort((a, b) => priority(a) - priority(b));
    const best = nodes.get(ordered[0]);
    // 同一 Host 可能先给出播放地址，随后才有可测速的 HTTPS 分片。
    const regular = [];
    for (const url of urls) {
      const host = mediaHost(url, base);
      if (host && host !== AKAMAI && !resources.has(host))
        regular.push({ url, node: nodes.get(host) });
    }
    regular.sort((a, b) => PRIORITY[a.node.type] - PRIORITY[b.node.type]);
    const samples = regular
      .filter(({ node }) => eligible(node))
      .map(({ url }) => url);
    const akamai = resources.has(AKAMAI)
      ? []
      : backupUrls.filter((url) => mediaHost(url, base) === AKAMAI);
    const secure = (url) => isSegment(url) && protocol(url, base) === "https:";
    Object.assign(track, {
      resources,
      nodes,
      preferred: eligible(best) ? best.url : "",
      ordered: ordered.map((host) => [host, nodes.get(host).url]),
      regular: regular[0]?.url,
      akamai: akamai[0],
      segment: samples.find(secure),
      akamaiSegment: akamai.find(secure),
      httpRegular: samples.some((url) => isSegment(url) && !secure(url)),
      httpAkamai: akamai.some((url) => isSegment(url) && !secure(url)),
    });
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

  function commitTracks(entries, target, observed) {
    let changed = false;
    for (const { item, fields, track } of entries) {
      // 整轨无四类时不做任何写入，连重复项、空值和字段有无都保留。
      if (!track.preferred) continue;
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
      for (const key of Object.keys(fields)) {
        if (key.startsWith("backup")) {
          backupKeys.push(key);
          continue;
        }
        write(key, mainUrl(track.original[key], target, track, observed));
        excluded.add(playbackHost(fields[key], track.base));
      }
      if (!backupKeys.length) backupKeys.push("backupUrl");
      const chain = track.ordered
        .filter(([host]) => !excluded.has(host))
        .map(([, url]) => url);
      for (const key of backupKeys) write(key, chain.slice());
    }
    return changed;
  }

  function rewritePlayInfo(payload, target, base = MAIN_URL) {
    const entries = collectTracks(payload, base);
    const tracks = entries.map((entry) => entry.track);
    commitTracks(entries, target, videoHosts(tracks));
    return tracks;
  }

  // 整轮选同一轨道。播放用的第一条 Akamai 备用未必是可测速的分片。
  function selectSample(tracks) {
    return (
      tracks.find((t) => t.segment && t.akamaiSegment) ||
      tracks.find((t) => t.segment) ||
      tracks.find((t) => t.akamaiSegment)
    );
  }

  function sampleFor(
    tracks,
    host,
    track = selectSample(tracks),
    observed = videoHosts(tracks),
  ) {
    if (!track || !lockTarget(host, observed)) return "";
    if (host === AKAMAI) return track.akamaiSegment || "";
    if (!track.segment) return "";
    return mediaHost(track.segment, track.base) === host
      ? track.segment
      : withHost(track.segment, host);
  }

  const hasHttp = (track) => track.httpRegular || track.httpAkamai;
  const HTTP_SKIP = "仅有 HTTP 样本，已跳过测速";

  function isPlayUrl(url, base) {
    if (!/(?:^|\/)playurl(?:[/?#]|$)/i.test(url)) return false;
    try {
      const { protocol, hostname, pathname } = new URL(url, base);
      return (
        (protocol === "https:" || protocol === "http:") &&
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
    let departed = { generation: 0, order: 0, cid: view.ids.cid };
    state.revision = 0;
    const emptyRequests = () => ({ video: null, audio: null });
    state.requests = emptyRequests();

    function locationInfo() {
      const url = new URL(page.location.href);
      const params = url.searchParams;
      const ids = {};
      for (const key of ["p", "cid", "bvid", "aid"]) {
        if (params.has(key)) ids[key] = params.get(key);
      }
      const bvid = /^\/video\/(BV[\w-]+)\/?$/i.exec(url.pathname)?.[1];
      // 普通视频页补减末尾斜杠不代表再次切集。
      const path = bvid ? "/video/" + bvid : url.pathname;
      return { key: JSON.stringify([path, ids]), ids, bvid };
    }

    function notify() {
      try {
        update();
      } catch {
        /* 列表更新失败不能阻断媒体请求。 */
      }
    }

    function activate(record, track = null, confirmed = false) {
      if (confirmed) state.revision++;
      if (confirmed || current !== record) {
        current = record;
        state.tracks = record?.tracks ?? [];
        state.observed = record?.observed ?? new Map();
        // 预取阶段的请求不带入新视图。精确请求触发接管时只填它所属的一行。
        state.requests = emptyRequests();
      }
      if (track) {
        const { kind } = track.identity;
        const slot = kind === "video" || kind === "durl" ? "video" : "audio";
        const host = track.current;
        const label = nodeLabel(nodeFor(host, record.observed, track));
        const previous = state.requests[slot];
        if (previous?.host === host && previous.label === label) return;
        state.requests[slot] = { host, label };
      }
      notify();
    }

    function matchesView(record) {
      // 路径中的 BV 能排除另一视频，但单凭同一 BV 不能确认分 P。
      if (view.bvid && record.ids.bvid && view.bvid !== record.ids.bvid)
        return false;
      const keys = Object.keys(view.ids).filter((key) => record.ids[key]);
      if (keys.some((key) => view.ids[key] !== record.ids[key])) return false;
      if (view.ids.cid) return keys.includes("cid") || null;
      if (view.ids.p) return keys.includes("p") || null;
      return keys.length > 0 || null;
    }

    function canResume(record, key) {
      if (!record.prefetch || record.generation < departed.generation)
        return false;
      const matches = matchesView(record);
      if (matches === false) return false;
      const { cid } = record.ids;
      if (cid && cid === departed.cid && cid !== view.ids.cid) return false;
      if (matches === true) return true;
      // 标识不足时只认较新记录的精确 GET。旧记录也能命中的地址不能证明已经换集。
      if (!key || record.order <= departed.order) return false;
      return !recent.some((r) => r.order <= departed.order && r.links.has(key));
    }

    function navigate() {
      const next = locationInfo();
      if (next.key === view.key) return;
      // 连播可能先切 BV 再补分 P。未发生媒体请求的中间页仍可等精确 GET 确认。
      const intermediate =
        generation > 0 &&
        current?.api &&
        !current.used &&
        view.bvid &&
        view.bvid === next.bvid &&
        !view.ids.p;
      if (intermediate) current.prefetch = true;
      const previous = intermediate
        ? recent.find((r) => r.generation === generation && r.used)
        : current;
      if (previous) {
        departed = {
          generation,
          order: previous.order,
          cid: previous.ids.cid || view.ids.cid,
        };
      }
      view = next;
      generation++;
      // 只有可信标识指向新页面时直接采用预取，否则等该记录的精确分段请求。
      const prefetched = recent.find((record) => canResume(record));
      if (prefetched) prefetched.generation = generation;
      activate(prefetched ?? null, null, true);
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
        entries.map(({ track, fields }) => [track.identity, fields]),
      ]);
    }

    function rolesFor(links, key) {
      if (!links.has(key)) links.set(key, { backups: [] });
      return links.get(key);
    }

    function indexLinks({ links, observed }, entries) {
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

          const next = primary
            ? mainUrl(url, state.locked, track, observed)
            : switchUrl(url, state.locked, track, observed);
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
        if (!request.api) {
          const copies = recent.filter(
            (r) =>
              r.output === input &&
              new URL(r.base).protocol === new URL(request.base).protocol &&
              (r.generation === generation ||
                r.received === generation ||
                (refresh && r.order === request.order)),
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
            if (refresh) {
              // 授权前可能已提升主地址。用首次读取的主备和类型补锁，避免把
              // 改写结果当成新来源，或为同一次初始化占用第二份历史记录。
              entries.forEach((entry, i) => {
                entry.track = source.tracks[i];
              });
              const changed = commitTracks(
                entries,
                state.locked,
                source.observed,
              );
              source.output = snapshot(entries, identity);
              source.changed = source.output !== source.input;
              source.links.clear();
              indexLinks(source, entries);
              return changed;
            }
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
          observed: videoHosts(tracks),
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
        record.prefetch = samePage
          ? newer && (matches === false || Boolean(current))
          : request.api && !current;
        // 先登记再逐字段提交。已登记的只读轨道仍能通过请求层选路。
        const index = recent.findIndex((r) => r.order <= record.order);
        recent.splice(index < 0 ? recent.length : index, 0, record);
        if (recent.length > 6) recent.pop();
        if (!recent.includes(record)) return false;
        record.changed = commitTracks(entries, state.locked, record.observed);
        indexLinks(record, entries);
        record.output = record.changed ? snapshot(entries, identity) : input;
        // 已知同一 cid 的新清晰度可以立即更新。其他未确认的接口仍按预取处理。
        const sameCid = ids.cid && ids.cid === current?.ids.cid;
        const pending =
          request.api &&
          matches !== true &&
          (newContent || (current?.used && !sameCid));
        if (samePage && newer && matches !== false && !pending) {
          activate(record, null, Boolean(newContent));
        } else if (!samePage && !current && canResume(record)) {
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

    function route(url, method, rebuild = (value) => value) {
      if (!recent.length || !playbackHost(url, base())) return url;
      const key = absolute(url);
      for (const record of recent) {
        const roles = record.links.get(key);
        if (!roles) continue;
        const { main, backups, restore } = roles;
        const target = lockTarget(state.locked, record.observed);
        // 原主地址也可能排入回退链。看到该轨改写后的主请求前，优先按缓存的
        // 原主地址选路；之后允许播放器回退，包括同一备用上的后续 Range。
        const fallback = backups.find(
          (b) => b.inChain && b.track.requestedLock === target,
        );
        const match = fallback || main || backups[0] || (!target && restore);
        if (!match) continue;
        // 精确命中后再读取请求选项，无关请求不触发导航或状态更新。
        if (String(method()).toUpperCase() !== "GET") return url;
        navigate();
        const useMain = main && !fallback;
        let next = url;
        if (useMain)
          next = mainUrl(match.url, target, match.track, record.observed);
        else if (match === restore) next = match.url;
        const routed = absolute(next);
        const send = routed === key ? url : rebuild(next);
        if (!send) {
          // 无法重建 Request 时原样放行，只记录当前视图实际使用的主机。
          if (record === current) {
            match.track.current = playbackHost(url, base());
            activate(record, match.track);
          }
          return url;
        }
        if (useMain) {
          if (key !== match.key && key === routed)
            match.track.requestedLock = target;
          if (routed !== key) rolesFor(record.links, routed).main ??= match;
        }
        match.track.current = playbackHost(next, match.track.base);
        if (
          !current &&
          record.generation !== generation &&
          canResume(record, key)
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
          activate(record, match.track, record !== current);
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
          .apply(this, arguments)
          .then((response) => wrapResponse(response, request));
      }
      const next = route(
        url,
        () => init?.method ?? input?.method ?? "GET",
        (value) => rebuildRequest(input, value),
      );
      return next === url
        ? originalFetch.apply(this, arguments)
        : originalFetch.call(this, next, init);
    };

    const responses = new WeakMap();
    const responseHooks = [];
    for (const key of ["response", "responseText"]) {
      const descriptor = Object.getOwnPropertyDescriptor(proto, key);
      if (!descriptor?.configurable || !descriptor.get) continue;
      responseHooks.push({
        key,
        original: descriptor.get,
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

    function inheritsResponse(xhr, key, original) {
      // 页面可能已在实例、子类或原型上定义了自己的响应读取方式。
      for (let owner = xhr; owner; owner = Object.getPrototypeOf(owner)) {
        const descriptor = Object.getOwnPropertyDescriptor(owner, key);
        if (descriptor) return owner === proto && descriptor.get === original;
      }
      return false;
    }

    proto.open = function (method, url, ...rest) {
      const address = String(url);
      if (isPlayRequest(address)) {
        responses.set(this, { request: begin(address) });
        for (const { key, original, get } of responseHooks) {
          if (!inheritsResponse(this, key, original)) continue;
          // 通常只挂接这一实例。不可扩展时沿用原型兜底，仍按 WeakMap 区分请求。
          if (!Reflect.defineProperty(this, key, { configurable: true, get }))
            Reflect.defineProperty(proto, key, { get });
        }
      } else {
        if (responses.delete(this)) {
          // 同一实例可以反复 open。只移除本脚本设置且未被页面替换的读取器。
          for (const { key, get } of responseHooks) {
            if (Object.getOwnPropertyDescriptor(this, key)?.get === get)
              Reflect.deleteProperty(this, key);
          }
        }
        const next = route(address, () => method);
        if (next !== address) return open.call(this, method, next, ...rest);
      }
      return open.apply(this, arguments);
    };

    const prior = Object.getOwnPropertyDescriptor(page, "__playinfo__");
    let initial = page.__playinfo__;
    let initialRequest;
    if (!prior || (prior.configurable && prior.writable)) {
      Object.defineProperty(page, "__playinfo__", {
        configurable: true,
        enumerable: prior?.enumerable ?? true,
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
          for (const track of record.tracks) track.requestedLock = undefined;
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

  // 列表汇总当前视频，类型和厂商成对取自最高优先级轨道，同级保留首次出现者。
  function videoHosts(tracks) {
    const resources = tracks[0]?.resources ?? resourceHosts(tracks);
    const observed = new Map();
    for (const track of tracks) {
      const nodes =
        track.nodes ?? trackHosts(track.urls, track.base, resources);
      for (const [host, node] of nodes) {
        const previous = observed.get(host);
        if (!previous || PRIORITY[node.type] < PRIORITY[previous.type])
          observed.set(host, node);
      }
    }
    // 单独取出某条轨道测速时也要排除其他轨道命中特殊路径的目标。
    for (const host of resources)
      if (!observed.has(host)) observed.set(host, MCDN);
    return observed;
  }

  function candidates(state, observed = videoHosts(state.tracks)) {
    return HOSTS.filter((host) => lockTarget(host, observed)).concat(
      [...observed.keys()]
        .filter((host) => !BUILTIN.has(host) && lockTarget(host, observed))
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
    const observed = videoHosts(tracks);
    const active = () =>
      !options.signal.aborted && options.active?.() !== false;
    for (const host of hosts) {
      if (!active()) break;
      if (!lockTarget(host, observed)) continue;
      const url = sampleFor(tracks, host, track, observed);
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

  function trackLabel(identity) {
    const {
      kind,
      index,
      id,
      quality,
      codecs,
      codecid,
      width,
      height,
      bandwidth,
    } = identity;
    const names = {
      video: "Video",
      audio: "Audio",
      dolby: "杜比",
      flac: "无损",
      durl: "durl",
    };
    const parts = [names[kind] + " #" + (index + 1)];
    // 只展示预期格式的轨道元数据，避免把任意接口字符串带到统计页。
    const number = (value) =>
      (typeof value === "number" || typeof value === "string") &&
      /^\d{1,12}$/.test(value);
    if (number(id)) parts.push("ID " + id);
    else if (number(quality)) parts.push("清晰度 " + quality);
    if (typeof codecs === "string" && /^[\w., -]{1,80}$/.test(codecs))
      parts.push(codecs);
    else if (number(codecid)) parts.push("编码 " + codecid);
    if (number(width) && number(height)) parts.push(width + "×" + height);
    if (number(bandwidth)) parts.push(Math.round(bandwidth / 1000) + " kbps");
    return parts.join(" · ");
  }

  function unmatchedStats(tracks) {
    const hosts = new Map();
    const mcdn = new Set();
    const unknown = new Set();
    let involved = 0,
      withoutAlternative = 0;
    for (const track of tracks) {
      const unmatched = [...track.nodes].filter(([, node]) => !eligible(node));
      if (!unmatched.length) continue;
      involved++;
      if (!track.preferred) withoutAlternative++;
      const hostOf = (url) => playbackHost(url, track.base);
      const primary = new Set(track.primaryUrls.map(hostOf));
      const backup = new Set(track.backupUrls.map(hostOf));
      const label = trackLabel(track.identity);
      for (const [host, { type }] of unmatched) {
        (type === "MCDN" ? mcdn : unknown).add(host);
        if (!hosts.has(host))
          hosts.set(host, {
            primary: 0,
            backup: 0,
            withoutAlternative: 0,
            details: [],
          });
        const row = hosts.get(host);
        const roles = [];
        if (primary.has(host)) {
          row.primary++;
          roles.push("主地址");
        }
        if (backup.has(host)) {
          row.backup++;
          roles.push("备用");
        }
        if (!track.preferred) {
          row.withoutAlternative++;
          roles.push("无替代");
        }
        row.details.push(type + " · " + label + " · " + roles.join(" / "));
      }
    }
    return {
      hosts,
      mcdn: mcdn.size,
      unknown: unknown.size,
      involved,
      withoutAlternative,
    };
  }

  function registerMenus(state, player, setup) {
    let styled = false;
    let cache; // undefined 表示尚未打开列表，null 表示无缓存或已重置。
    let results = {};
    let savedAt = null;
    let dialog = null;
    let statsDialog = null;
    let running = null;
    let message = "";

    function ensurePanelStyle() {
      if (styled) return;
      GM_addStyle(`
      dialog.bili-cdn-panel { position:fixed; inset:0; margin:auto; box-sizing:border-box; padding:18px;
        width:min(640px, 94vw); max-height:86vh; overflow:auto; border:none; border-radius:14px;
        background:white; color:#172b3e; font:14px/1.5 system-ui,sans-serif; text-align:left;
        box-shadow:0 12px 42px #172b3e44; color-scheme:light }
      dialog.bili-cdn-panel::backdrop { background:#10203055 }
      dialog.bili-cdn-panel header { display:flex; align-items:center; flex-wrap:wrap; gap:10px }
      dialog.bili-cdn-panel strong { flex:1; font-size:17px }
      dialog.bili-cdn-panel button { cursor:pointer; font:inherit; padding:5px 10px; white-space:nowrap;
        border:none; border-radius:7px; color:#065b77; background:#e7f6fb }
      dialog.bili-cdn-panel button:enabled:hover { background:#005d7e; color:white }
      dialog.bili-cdn-panel button:disabled { opacity:.6; cursor:default }
      dialog.bili-cdn-panel [hidden] { display:none !important }
      dialog.bili-cdn-panel p { margin:8px 0; overflow-wrap:anywhere }
      dialog.bili-cdn-panel .scroll { max-height:52vh; overflow:auto; overscroll-behavior:contain }
      dialog.bili-cdn-panel table { width:100%; border-collapse:collapse; font:inherit; font-variant-numeric:tabular-nums }
      dialog.bili-cdn-panel :is(th,td) { text-align:right; padding:7px 4px; border-bottom:1px solid #edf1f5 }
      dialog.bili-cdn-panel :is(th,td):first-child { text-align:left; overflow-wrap:anywhere; width:56% }
      dialog.bili-cdn-panel th { position:sticky; top:0; background:#f4f8fa; font-size:12px }
      dialog.bili-cdn-panel small, dialog.bili-cdn-panel .status { font-size:12px; color:#526678 }
      dialog.bili-cdn-panel .status:empty { display:none }
      dialog.bili-cdn-panel small { display:flex; align-items:center; flex-wrap:wrap; gap:2px 8px; margin-top:3px }
      dialog.bili-cdn-panel#bili-cdn-list header { justify-content:flex-end }
      dialog.bili-cdn-panel#bili-cdn-list .summary { white-space:pre-line }
      dialog.bili-cdn-panel#bili-cdn-list :is(th,td):not(:first-child) { text-align:center }
      dialog.bili-cdn-panel#bili-cdn-list :is(th,td):first-child { width:64% }
      dialog.bili-cdn-panel#bili-cdn-list :is(th,td):nth-child(2),
      dialog.bili-cdn-panel#bili-cdn-list :is(th,td):nth-child(3) { width:11% }
      dialog.bili-cdn-panel#bili-cdn-list :is(th,td):nth-child(4) { width:14% }
      dialog.bili-cdn-panel#bili-cdn-list .actions { display:flex; flex-wrap:wrap; justify-content:flex-end; gap:8px; max-width:100% }
      dialog.bili-cdn-panel#bili-cdn-list .actions button { box-sizing:border-box; max-width:100%; white-space:normal; overflow-wrap:anywhere }
      dialog.bili-cdn-panel#bili-cdn-list :is(.cdn-source,.cdn-type) { padding:1px 6px; border-radius:5px; white-space:nowrap;
        font-weight:500; background:#edf2f7; color:#435b71 }
      dialog.bili-cdn-panel#bili-cdn-list .cdn-source.cdn-video { background:#dbf6ee; color:#086451 }
      dialog.bili-cdn-panel#bili-cdn-stats { width:min(660px, 94vw) }
      dialog.bili-cdn-panel#bili-cdn-stats td { vertical-align:top }
      dialog.bili-cdn-panel#bili-cdn-stats small { display:block }
      dialog.bili-cdn-panel#bili-cdn-list tr.selected { background:#e6f8ff }
      dialog.bili-cdn-panel#bili-cdn-list .failed { color:#aa4319 }
    `);
      styled = true;
    }

    function lock(host) {
      if (host && !lockTarget(host, state.observed)) return;
      player.setLock(host);
      GM_setValue("lockedHost", host);
      message = "";
      render();
    }

    const restoreDefault = () => lock("");

    function sourceBadge(host, fromVideo) {
      const builtIn = BUILTIN.has(host);
      const badge = document.createElement("span");
      badge.className = "cdn-source";
      if (fromVideo) {
        badge.className += " cdn-video";
        badge.textContent = builtIn ? "内置 · 当前视频" : "当前视频";
        badge.title = "来自当前视频的原始播放地址（含备用地址）";
      } else {
        badge.textContent = "内置";
      }
      return badge;
    }

    function addRow(body, host, observedNode, view) {
      const result = results[host];
      const selected = host === state.locked;
      const row = body.insertRow();
      if (selected) row.className = "selected";
      const name = row.insertCell();
      name.textContent = host;
      const meta = document.createElement("small");
      const node = observedNode ?? BUILTIN.get(host);
      const provider = document.createElement("span");
      provider.textContent = node.vendor;
      provider.hidden = !node.vendor;
      const type = document.createElement("span");
      type.textContent = node.type;
      type.className = "cdn-type";
      const note = document.createElement("span");
      const info = [];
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
        sourceBadge(host, Boolean(observedNode)),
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

    function lockStatus() {
      const { locked, tracks, observed } = state;
      if (!locked) return "未锁定（跟随播放器）";
      const label = `${locked}（${nodeLabel(nodeFor(locked, observed))}）`;
      const unavailable = label + " · 本视频不可用";
      const target = lockTarget(locked, observed);
      if (!target) return unavailable;
      const primary = tracks.filter((t) => t.primary);
      if (!primary.length) return label;
      const allowed = primary.filter((t) => lockTarget(target, observed, t));
      const ready = allowed.filter(
        (t) =>
          playbackHost(mainUrl(t.primary, target, t, observed), t.base) ===
          target,
      );
      if (ready.length === primary.length) return label;
      return ready.length ? label : unavailable;
    }

    function requestLabel(request) {
      return request ? `${request.host}（${request.label}）` : "等待请求";
    }

    // 请求随播放器同步更新，不参与测速样本和节点快照。
    function renderSummary(lockLabel) {
      dialog.querySelector(".summary").textContent = [
        "当前锁定：" + lockLabel,
        "当前视频请求：" + requestLabel(state.requests.video),
        "当前音频请求：" + requestLabel(state.requests.audio),
      ].join("\n");
    }

    function render() {
      if (!dialog) return;
      const view = running ?? state;
      const observed = view.observed;
      const label = lockStatus();
      renderSummary(label);
      const ordered = candidates(state, observed);
      const count = ordered.filter((host) => results[host]).length;
      const hosts = running
        ? running.hosts
        : count
          ? rank(ordered, results)
          : ordered;
      const time =
        savedAt && count
          ? "上次测速 " + new Date(savedAt).toLocaleString() + "（共享缓存） · "
          : "";
      const sample = selectSample(view.tracks);
      const unavailable = view.tracks.some(hasHttp)
        ? HTTP_SKIP
        : "暂无 .m4s 样本，请播放视频或切换清晰度。";
      const progress = running
        ? "已测 " + count + " / " + hosts.length + " · 关闭列表将取消测速"
        : sample
          ? ""
          : unavailable;
      dialog.querySelector(".status").textContent = time + message + progress;
      const speed = dialog.querySelector(".speed");
      speed.textContent = running ? "取消测速" : "开始测速";
      speed.disabled = !running && !sample;
      dialog.querySelector(".restore").disabled = !state.locked;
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

    function renderStats() {
      if (!statsDialog) return;
      const { hosts, mcdn, unknown, involved, withoutAlternative } =
        unmatchedStats(state.tracks);
      statsDialog.querySelector(".summary").textContent =
        `MCDN Host ${mcdn} · 未知 Host ${unknown} · 涉及轨道 ${involved} · 无替代轨道 ${withoutAlternative}`;
      const body = statsDialog.querySelector("tbody");
      body.replaceChildren();
      for (const [host, entry] of hosts) {
        const { primary, backup, details } = entry;
        const row = body.insertRow();
        const name = row.insertCell();
        name.textContent = host;
        for (const text of details) {
          const detail = document.createElement("small");
          detail.textContent = text;
          name.append(detail);
        }
        for (const count of [
          details.length,
          primary,
          backup,
          entry.withoutAlternative,
        ])
          row.insertCell().textContent = String(count);
      }
    }

    function cleanup(node) {
      if (node === statsDialog) statsDialog = null;
      else if (node === dialog) {
        dialog = null;
        cancel();
      } else return;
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
      node.className = "bili-cdn-panel";
      const stats = node === statsDialog;
      node.id = stats ? "bili-cdn-stats" : "bili-cdn-list";
      node.setAttribute("aria-label", stats ? "MCDN 统计" : "BiliPin 列表");
      node.innerHTML = stats
        ? `
        <header><strong>MCDN 统计</strong><button class="close">关闭</button></header>
        <p class="summary" role="status"></p>
        <div class="scroll"><table>
          <thead><tr><th>Host / 类型与原始轨道</th><th>轨道数</th><th>主地址次数</th><th>备用次数</th><th>无替代轨道数</th></tr></thead>
          <tbody></tbody>
        </table></div>`
        : `
        <header><strong>BiliPin</strong>
          <span class="actions"><button class="restore">恢复默认 CDN</button><button class="reset">重置测速数据</button></span>
          <span class="actions"><button class="speed">开始测速</button><button class="close">关闭</button></span>
        </header>
        <p class="summary"></p><p class="status" role="status"></p>
        <div class="scroll"><table>
          <thead><tr><th>节点 / 状态</th><th>延迟<br>ms</th><th>下载<br>MB/s</th><th>操作</th></tr></thead>
          <tbody></tbody>
        </table></div>`;
      const close = node.querySelector(".close");
      close.setAttribute("autofocus", "");
      if (!stats) {
        node.querySelector(".restore").onclick = () => {
          restoreDefault();
          close.focus?.();
        };
        node.querySelector(".reset").onclick = resetResults;
        node.querySelector(".speed").onclick = () => {
          if (node !== dialog || !node.open) return;
          return running ? cancel() : startTest();
        };
      }
      // 显式接管 Esc，确认关闭时同步中止。原生 close 事件可能晚于下一次打开。
      close.onclick = () => {
        if (node !== (stats ? statsDialog : dialog)) return;
        if (!stats) cancel();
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
      node.showModal();
      if (!node.open) throw new Error("对话框未打开");
      // 确认弹层能打开后再加载样式和列表缓存，在本轮绘制前同步填充。
      ensurePanelStyle();
      if (stats) renderStats();
      else {
        if (cache === undefined) {
          cache = readSpeedCache();
          results = cache?.results ?? {};
          savedAt = cache?.savedAt ?? null;
        }
        render();
      }
      close.focus?.();
    }

    function openPanel(stats) {
      player.navigate();
      const previous = stats ? statsDialog : dialog;
      if (previous?.open) return true;
      if (previous) cleanup(previous);
      let node;
      try {
        node = document.createElement("dialog");
        if (stats) statsDialog = node;
        else dialog = node;
        show(node);
        return true;
      } catch {
        if (node) cleanup(node);
        warn(
          "无法打开" +
            (stats ? "统计页" : " CDN 列表") +
            "，请等待页面加载完成，或使用支持原生对话框的浏览器。",
        );
        return false;
      }
    }

    const openList = () => openPanel(false);

    async function startTest() {
      player.navigate();
      if (!selectSample(state.tracks)) {
        message = "";
        return render();
      }
      const controller = new AbortController();
      const observed = state.observed;
      const hosts = candidates(state, observed);
      const batch = {
        controller,
        hosts,
        observed,
        tracks: state.tracks,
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
      message = "";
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
      if (running) {
        // 同一 cid 也可能更新路径证据，不能等到下次媒体请求才停止旧目标。
        const changed = state.tracks !== running.tracks;
        const resources = state.tracks[0]?.resources;
        const conflict =
          changed &&
          resources?.size &&
          running.hosts.some((host) => resources.has(host));
        const { video, audio } = state.requests;
        if (
          state.revision !== running.revision ||
          (changed && (video || audio)) ||
          conflict
        )
          cancel(true);
      }
      if (lastTracks === state.tracks) {
        // 仅请求发生变化，保留表格和当前焦点。
        if (dialog) renderSummary(lockStatus());
        return;
      }
      lastTracks = state.tracks;
      message = "";
      renderStats();
      render();
    }
    // 注册部分成功时，重试仅补齐缺少的入口。已经注册的回调继续使用同一份界面状态。
    const commands = [
      ["打开 CDN 列表与结果", openList],
      ["恢复默认 CDN", restoreDefault],
      ["查看 MCDN 统计", () => openPanel(true)],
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
      cdnInfo,
      cdnType: (host, urls = []) =>
        cdnInfo(host.toLowerCase(), urls[0], resourceHosts([{ urls }])).type,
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
  if (page[installed] === true) return;
  const setup = page[installed] ?? {
    state: { locked: "", tracks: [], observed: new Map() },
    count: 0,
  };
  // 等待授权和 DOM 时，页面只需看到防重复标记。
  Object.defineProperty(page, installed, { value: true, configurable: true });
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
    Object.defineProperty(page, installed, {
      value: true,
      configurable: false,
    });
  } catch {
    // 仅失败时暂存断点，重试时复用已安装的挂钩和已注册的菜单。
    Object.defineProperty(page, installed, {
      value: setup,
      configurable: true,
    });
    if (page.self === page.top)
      warn("CDN 脚本初始化未完成，请检查脚本授权，重新运行或刷新页面。");
  }
})();
