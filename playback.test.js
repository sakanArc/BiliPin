"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  AKAMAI,
  HOSTS,
  mediaHost,
  switchUrl,
  rewritePlayInfo,
  sampleFor,
  candidates,
  isPlayUrl,
  cdnType,
} = require("./BiliPin.user.js");

const [ali, alib, , cos] = HOSTS;
const video = `https://${ali}/upgcxcode/01/test.m4s?x=1&x=2%2f%3D&space=+%20&empty=#part`;
const audio = `https://${cos}/audio.m4s`;
const overseas = `https://${AKAMAI}/other/path.m4s?variant=overseas`;

test("只替换主机，保留原始路径、转义、重复参数、片段和协议", () => {
  assert.equal(switchUrl(video, cos), video.replace(ali, cos));
  for (const prefix of ["//", "http://", "https://"]) {
    const path = "/a/../b/%2Fa.mp4?name=a+b&name=%2F&url=https://example.org/";
    assert.equal(
      switchUrl(prefix + "local.mcdn.bilivideo.cn:4483" + path, ali),
      prefix + ali + path,
    );
  }
  assert.equal(switchUrl(video, ""), video);
  assert.equal(switchUrl(video, ali), video);
});

test("无效目标、相似域名、非媒体地址和非字符串保持原样", () => {
  for (const input of [
    null,
    {},
    42,
    "blob:https://www.bilibili.com/sample",
    "/file.m4s",
    `https://${ali}.example.org/a.m4s`,
    "https://fakebilivideo.com/v.flv",
    "https://else.akamaized.net/v.m4s",
    `https://name@${ali}/v.m4s`,
    `https://${ali}/img.webp?url=abc.m4s`,
    `https://${ali}/a.mp4.jpg`,
    `https://${ali}/a.m4s/other`,
    `ftp://${ali}/a.m4s`,
  ]) {
    assert.equal(mediaHost(input), "");
    assert.equal(switchUrl(input, cos), input);
  }
  for (const host of [
    "evil.example.org",
    ali + "/path",
    "a@" + ali,
    ali + ":99999",
    undefined,
  ]) {
    assert.equal(switchUrl(video, host), video);
  }
});

test("类型结合主机和原始 os 参数，os=mcdn 不再覆盖可靠类型", () => {
  const edge = "edge.bilivideo.cn:4483";
  const tf = "upos-tf-all-ali.bilivideo.com";
  for (const [host, expected] of [
    ["upos-sz-mirrorbos.bilivideo.com", "Mirror"],
    [AKAMAI, "Mirror"],
    ["upos-bstar-mirrorcf1.bilivideo.com", "Mirror"],
    [tf, "TF"],
    ["cn-hk-eq-bcache-01.bilivideo.com", "BCache"],
    ["cn-edge.bilivideo.cn:80", "BCache"],
    ["upos-sz-estgoss.bilivideo.com", "UPOS"],
    ["upos-sz-upcdnbda2.bilivideo.com", "PCDN"],
    ["edge.mcdn.bilivideo.cn:4483", "MCDN · PCDN"],
    [edge, "PCDN"],
  ])
    assert.equal(cdnType(host), expected, host);
  const urls = (host, ...queries) =>
    queries.map((q) => "//" + host + "/v.m4s?" + q);
  assert.equal(cdnType(edge, urls(edge, "a=1&os=bcache")), "BCache");
  assert.equal(cdnType(edge, urls(edge, "os=upos")), "UPOS");
  assert.equal(cdnType(edge, urls(edge, "path=os=mcdn#os=mcdn")), "PCDN");
  assert.equal(cdnType(tf, urls(tf, "os=upos")), "TF");
  assert.equal(cdnType(ali, urls(ali, "os=upos&os=mcdn")), "Mirror");
  const conflict = urls(edge, "os=upos", "os=MCDN", "os=bcache");
  assert.equal(cdnType(edge, conflict), "BCache");
  assert.equal(cdnType(edge, conflict.reverse()), "BCache");
});

test("只有独立 mcdn 标签紧邻 bilivideo.com/cn 域尾才标 MCDN · PCDN", () => {
  for (const host of [
    "mcdn.bilivideo.com",
    "MCDN.BILIVIDEO.CN:8443",
    "a.b.mcdn.bilivideo.com:4483",
  ])
    assert.equal(cdnType(host), "MCDN · PCDN", host);
  for (const host of [
    "x.mcdn.bilivideo.net",
    "192.0.2.8:8080",
    "edge-mcdn.bilivideo.cn",
    "mcdn.edge.bilivideo.cn",
    "mcdn.bilivideo.com.example.org",
    "other.example.org",
  ]) {
    const url = "//" + host + "/v1/resource?os=mcdn";
    assert.equal(cdnType(host, [url]), "PCDN", host);
  }
  assert.equal(cdnType("cn-mcdn.bilivideo.cn"), "BCache");
});

const mcdn = "https://edge.mcdn.bilivideo.cn:4483/v1/resource?part=1";
const ipStream = "http://192.0.2.8:8080/v1/resource/part?x=1";
const resourceSegment = "//edge.mcdn.bilivideo.com/v1/resource/part.m4s?x=2";
const otherMedia = "https://cn-edge.bilivideo.cn/stream.m4s?x=3";

test("各清晰度、视频、音频、杜比、无损和 durl 独立回退，未锁定不改主备字段", () => {
  const v = { baseUrl: video, backupUrl: [mcdn, otherMedia] };
  const a = { base_url: audio, backup_url: [ipStream, overseas] };
  const hd = { baseUrl: otherMedia };
  const dolby = { baseUrl: audio, backup_url: [mcdn] };
  const flac = { base_url: video, backupUrl: [ipStream] };
  const part = { url: otherMedia, backup_url: [overseas] };
  const data = {
    dash: {
      video: [v, hd],
      audio: [a],
      dolby: { audio: [dolby] },
      flac: { audio: flac },
    },
    durl: [part],
  };
  const before = structuredClone(data);
  rewritePlayInfo(data, "");
  assert.deepEqual(data, before);
  rewritePlayInfo(data, alib);
  for (const item of [v, hd, a, dolby, flac, part])
    assert.equal(new URL(item.baseUrl ?? item.base_url ?? item.url).host, alib);
  assert.deepEqual(v.backupUrl, [video, otherMedia, mcdn]);
  assert.deepEqual(hd.backupUrl, [otherMedia]);
  assert.deepEqual(a.backup_url, [audio, overseas, ipStream]);
  assert.ok(!("backupUrl" in a) && !("backup_url" in v));
  assert.deepEqual(dolby.backup_url, [audio, mcdn]);
  assert.deepEqual(flac.backupUrl, [video, ipStream]);
  assert.deepEqual(part.backup_url, [overseas, otherMedia]);
});

test("回退按六类稳定排序，按 Host 首次出现去重，排除最终主机，同步两种字段", () => {
  const tf = "//upos-tf-all-tx.bilivideo.com/v.m4s?os=mcdn";
  const upos = "https://edge.bilivideo.com/video.m4s?os=upos";
  const pcdn = "https://edge-mcdn.bilivideo.com/part.m4s?os=mcdn";
  const otherPort = video.replace(ali, ali + ":4483");
  const duplicate = video
    .replace(ali, ali.toUpperCase() + ":443")
    .replace("test", "later");
  const locked = video.replace(ali, alib + ":443");
  const item = {
    baseUrl: video,
    backupUrl: [pcdn, upos, overseas, mcdn, duplicate, locked],
    backup_url: [otherMedia, otherPort, ipStream, tf, overseas + "&again=1"],
  };
  rewritePlayInfo({ dash: { video: [item] } }, alib);
  const expected = [
    tf,
    video,
    overseas,
    otherPort,
    otherMedia,
    upos,
    mcdn,
    pcdn,
    ipStream,
  ];
  assert.equal(item.baseUrl, video.replace(ali, alib));
  assert.deepEqual(item.backupUrl, expected);
  assert.deepEqual(item.backup_url, expected);
});

test("特殊路径与陌生域名可原样回退，不能当作普通模板或扩大锁定范围", () => {
  const foreign = "https://edge.example.org/part.m4s";
  const foreignResource = "https://cache.example.org/v1/resource";
  const resource = "https://odd.bilivideo.com/v1/resource/part.m4s";
  const item = {
    baseUrl: resource,
    backupUrl: [foreign, mcdn, foreignResource],
  };
  const tracks = rewritePlayInfo({ dash: { video: [item] } }, alib);
  assert.equal(item.baseUrl, resource);
  assert.deepEqual(item.backupUrl, [mcdn, foreign, foreignResource]);
  assert.equal(sampleFor(tracks, alib), "");
  assert.ok(!candidates({ tracks }).includes("edge.example.org"));
  assert.ok(!candidates({ tracks }).includes("cache.example.org"));
  const promoted = { baseUrl: resource, backup_url: [foreign, video] };
  rewritePlayInfo({ dash: { video: [promoted] } }, alib);
  assert.equal(promoted.baseUrl, video.replace(ali, alib));
  assert.deepEqual(promoted.backup_url, [video, resource, foreign]);
});

test("特殊路径即使在 Akamai 备用中带有 m4s 扩展名也不参加测速", () => {
  const special = "https://" + AKAMAI + "/v1/resource/part.m4s";
  const item = { baseUrl: ipStream, backupUrl: [special] };
  const tracks = rewritePlayInfo({ dash: { audio: [item] } }, AKAMAI);
  assert.equal(item.baseUrl, special);
  assert.deepEqual(item.backupUrl, [ipStream]);
  assert.equal(sampleFor(tracks, AKAMAI), "");
  assert.equal(sampleFor(tracks, alib), "");
});

test("主字段拒写时按实际主机去重，备用拒写或禁止扩展时仍处理其他字段和轨道", () => {
  const refused = {
    get baseUrl() {
      return video;
    },
    set baseUrl(value) {},
    backup_url: [video, audio, overseas],
  };
  const locked = {
    baseUrl: video,
    get backupUrl() {
      return [otherMedia];
    },
    set backupUrl(value) {
      throw new Error("拒绝写入");
    },
    backup_url: [mcdn],
  };
  const sealed = Object.seal({ baseUrl: audio });
  const frozen = Object.freeze({
    base_url: video,
    backup_url: Object.freeze([mcdn]),
  });
  const last = { baseUrl: otherMedia, backup_url: null };
  const dash = { video: [refused, locked, sealed, frozen, last] };
  rewritePlayInfo({ dash }, alib);
  assert.deepEqual(refused.backup_url, [audio, overseas]);
  assert.equal(locked.baseUrl, video.replace(ali, alib));
  assert.deepEqual(locked.backupUrl, [otherMedia]);
  assert.deepEqual(locked.backup_url, [video, otherMedia, mcdn]);
  assert.deepEqual(sealed, { baseUrl: audio.replace(cos, alib) });
  assert.deepEqual(frozen, { base_url: video, backup_url: [mcdn] });
  assert.deepEqual(last.backup_url, [otherMedia]);
  assert.ok(!("backupUrl" in last));
});

test("特殊 MCDN 主备仅在锁定后使用同轨 Mirror 模板，保留原始来源和签名格式", () => {
  for (const source of [
    mcdn,
    ipStream,
    resourceSegment,
    "https://192.0.2.9/v1/resource.m4s",
    "https://edge.mcdn.bilivideo.net/v1/resource/part",
  ]) {
    const item = {
      baseUrl: source,
      backupUrl: [otherMedia, video],
      backup_url: [mcdn],
    };
    const data = {
      dash: { video: [item] },
      cover: source,
      ads: { durl: [{ url: source }] },
    };
    const initial = structuredClone(data);
    for (const target of [
      "",
      "invalid",
      "192.0.2.8:8080",
      "edge.mcdn.bilivideo.net",
    ]) {
      const tracks = rewritePlayInfo(data, target);
      assert.deepEqual(data, initial);
      assert.equal(tracks[0].urls[0], source);
      assert.equal(tracks[0].regular, video);
      assert.equal(sampleFor(tracks, alib), video.replace(ali, alib));
      assert.ok(!candidates({ tracks, locked: target }).includes(target));
    }
    const [track] = rewritePlayInfo(data, alib);
    assert.equal(track.urls[0], source);
    assert.equal(item.baseUrl, video.replace(ali, alib));
    const expected = [video, otherMedia];
    if (source === resourceSegment) expected.push(source);
    expected.push(mcdn);
    if (source !== resourceSegment && source !== mcdn) expected.push(source);
    assert.deepEqual(item.backupUrl, expected);
    assert.deepEqual(item.backup_url, expected);
    assert.equal(data.cover, source);
    assert.deepEqual(data.ads, initial.ads);
  }
});

test("特殊主流缺模板时保持原样，不借用其他轨道，Akamai 只提升同轨备用", () => {
  for (const target of [alib, AKAMAI]) {
    const videoTracks = [
      { base_url: resourceSegment },
      { baseUrl: mcdn, backup_url: [overseas] },
      { baseUrl: ipStream, backupUrl: [otherMedia] },
    ];
    const data = {
      dash: {
        video: videoTracks,
        audio: [{ base_url: video, backup_url: [overseas] }],
      },
    };
    const tracks = rewritePlayInfo(data, target);
    assert.equal(videoTracks[0].base_url, resourceSegment);
    assert.deepEqual(videoTracks[0].backupUrl, []);
    assert.equal(tracks[0].regular, undefined);
    assert.equal(sampleFor([tracks[0]], alib), "");
    assert.equal(sampleFor([tracks[0]], AKAMAI), "");
    assert.equal(videoTracks[1].baseUrl, target === AKAMAI ? overseas : mcdn);
    assert.deepEqual(videoTracks[1].backup_url, [
      target === AKAMAI ? mcdn : overseas,
    ]);
    assert.equal(sampleFor([tracks[1]], alib), "");
    assert.equal(
      videoTracks[2].baseUrl,
      target === AKAMAI
        ? ipStream
        : otherMedia.replace("cn-edge.bilivideo.cn", alib),
    );
    assert.deepEqual(
      videoTracks[2].backupUrl,
      target === AKAMAI ? [otherMedia] : [otherMedia, ipStream],
    );
  }
});

test("durl 主流使用同轨普通模板，普通 MCDN 分片仍可换主机，测速另选可用的 m4s", () => {
  const ordinary = "https://edge.mcdn.bilivideo.cn:4483/plain.m4s?os=mcdn";
  const mp4 = video.replace(".m4s", ".mp4");
  const durl = [
    { url: ipStream, backup_url: [ordinary, mp4] },
    { url: ordinary, backupUrl: [mcdn] },
  ];
  const tracks = rewritePlayInfo({ result: { durl } }, alib);
  assert.equal(durl[0].url, mp4.replace(ali, alib));
  assert.equal(durl[1].url, "https://" + alib + "/plain.m4s?os=mcdn");
  assert.deepEqual(durl[0].backup_url, [mp4, ordinary, ipStream]);
  assert.deepEqual(durl[1].backupUrl, [ordinary]);
  assert.equal(sampleFor([tracks[0]], alib), durl[1].url);
});

test("无关主机、无效 IP 和伪装的资源路径不触发特殊主流替换", () => {
  for (const url of [
    "https://edge.mcdn.bilivideo.cn.example.org/v1/resource",
    "https://999.0.2.1/v1/resource",
    "https://192.0.2.1:99999/v1/resource",
    "https://example.org/v1/resource",
    "https://edge.mcdn.bilivideo.com/other?to=/v1/resource",
  ]) {
    const item = { baseUrl: url, backupUrl: [video] };
    rewritePlayInfo({ dash: { video: [item] } }, alib);
    assert.equal(item.baseUrl, url);
  }
});

test("普通线路和 Akamai 之间不直接替换签名所在的主机", () => {
  assert.equal(switchUrl(video, AKAMAI), video);
  assert.equal(switchUrl(overseas, ali), overseas);
  const stream = { baseUrl: overseas, backup_url: [video] };
  rewritePlayInfo({ dash: { video: [stream] } }, cos);
  assert.equal(stream.baseUrl, video.replace(ali, cos));
  assert.deepEqual(stream.backup_url, [overseas, video]);
});

test("仅使用同轨道的 Akamai 备用地址，其他音轨与清晰度没有备用时不变", () => {
  const other = video.replace("test", "another");
  const dash = {
    video: [
      { baseUrl: other },
      { baseUrl: video, backupUrl: [video, overseas] },
    ],
    audio: [{ base_url: audio, backup_url: [audio] }],
  };
  const tracks = rewritePlayInfo({ data: { dash } }, AKAMAI);
  assert.equal(dash.video[0].baseUrl, other);
  assert.equal(dash.video[1].baseUrl, overseas);
  assert.deepEqual(dash.video[0].backupUrl, []);
  assert.deepEqual(dash.video[1].backupUrl, [video]);
  assert.equal(dash.audio[0].base_url, audio);
  assert.deepEqual(dash.audio[0].backup_url, []);
  assert.equal(sampleFor(tracks, AKAMAI), overseas);
  assert.equal(sampleFor(tracks, cos), video.replace(ali, cos));
  assert.equal(sampleFor([tracks[0]], AKAMAI), "");
  const only = rewritePlayInfo(
    { dash: { audio: [{ baseUrl: overseas }] } },
    ali,
  );
  assert.equal(sampleFor(only, ali), "");
  assert.equal(sampleFor(only, AKAMAI), "");
});

test("多层播放数据包含 DASH、杜比、无损音频、分段 durl 及两套字段名", () => {
  const ignored = "https://images.example.org/poster.jpg";
  const dash = {
    video: [
      {
        baseUrl: video,
        base_url: video,
        backupUrl: [audio, ignored],
        backup_url: [video],
      },
    ],
    audio: [{ base_url: audio, backup_url: null }],
    dolby: { audio: [{ baseUrl: audio }] },
    flac: { audio: { base_url: audio } },
  };
  const durl = [
    { url: video.replace(".m4s", ".flv"), backup_url: [audio] },
    { url: audio.replace(".m4s", ".mp4"), backupUrl: [video] },
  ];
  const payload = {
    data: { dash, cover: video, ads: { durl: [{ url: video }] } },
    result: { video_info: { durl } },
    url: video,
  };
  const tracks = rewritePlayInfo(payload, alib);
  assert.equal(tracks.length, 6);
  const v = video.replace(ali, alib);
  const a = audio.replace(cos, alib);
  assert.deepEqual(dash.video[0], {
    baseUrl: v,
    base_url: v,
    backupUrl: [video, audio],
    backup_url: [video, audio],
  });
  assert.equal(dash.audio[0].base_url, a);
  assert.deepEqual(dash.audio[0], { base_url: a, backup_url: [audio] });
  assert.equal(dash.dolby.audio[0].baseUrl, a);
  assert.deepEqual(dash.dolby.audio[0].backupUrl, [audio]);
  assert.equal(dash.flac.audio.base_url, a);
  assert.deepEqual(dash.flac.audio.backupUrl, [audio]);
  assert.deepEqual(durl, [
    {
      url: v.replace(".m4s", ".flv"),
      backup_url: [video.replace(".m4s", ".flv"), audio],
    },
    {
      url: a.replace(".m4s", ".mp4"),
      backupUrl: [audio.replace(".m4s", ".mp4"), video],
    },
  ]);
  assert.equal(payload.data.cover, video);
  assert.equal(payload.data.ads.durl[0].url, video);
  assert.equal(payload.url, video);
  assert.equal(sampleFor(tracks, cos), video.replace(ali, cos));
});

test("未锁定时只采集真实节点，与内置列表、历史锁定节点去重合并", () => {
  const extra = "edge.example.bilivideo.cn:4483";
  const locked = "another.bilivideo.com";
  const input = {
    result: {
      dash: {
        audio: [
          null,
          {
            baseUrl: audio,
            backup_url: [audio, video.replace(ali, extra), "invalid"],
          },
        ],
      },
    },
  };
  const before = structuredClone(input);
  const tracks = rewritePlayInfo(input, "");
  assert.deepEqual(before, input);
  const hosts = candidates({ tracks, locked });
  assert.equal(HOSTS.length, 26);
  assert.equal(hosts.length, HOSTS.length + 2);
  assert.deepEqual(new Set(hosts), new Set([...HOSTS, extra, locked]));
  assert.equal(sampleFor(tracks, extra), audio.replace(cos, extra));
  assert.deepEqual(rewritePlayInfo(null, ali), []);
  assert.deepEqual(rewritePlayInfo({ data: { durl: [null, {}] } }, ali), []);
});

test("未测速时按厂商和主机名排序，播放数据顺序、重复地址和锁定不改变内置顺序", () => {
  const mirrors = (...names) =>
    names.map((name) => `upos-sz-mirror${name}.bilivideo.com`);
  const expected = [
    ...mirrors("ali", "alib", "alidisp", "alio1"),
    "upos-tf-all-ali.bilivideo.com",
    ...mirrors("cos", "cosb", "cosdisp", "coso1"),
    "upos-tf-all-tx.bilivideo.com",
    ...mirrors("08c", "08ct", "08h", "hw", "hwb", "hwdisp", "hwo1"),
    "upos-tf-all-hw.bilivideo.com",
    ...mirrors("bd", "bdb", "bos"),
    AKAMAI,
    ...mirrors("aliov", "bdov", "cosov", "hwov"),
  ];
  const a = "a.bilivideo.cn:4483",
    m = "m.bilivideo.com",
    z = "z.bilivideo.com";
  const urls = [
    overseas,
    audio,
    video.replace(ali, z),
    video.replace(ali, a),
    audio.replace(cos, z),
  ];
  assert.deepEqual(candidates({ tracks: [], locked: "invalid" }), expected);
  for (const order of [urls, urls.slice().reverse()]) {
    const tracks = [{ urls: order }];
    assert.deepEqual(candidates({ tracks, locked: m }), [...expected, a, m, z]);
    for (const locked of [cos, z, ""]) {
      assert.deepEqual(candidates({ tracks, locked }), [...expected, a, z]);
    }
  }
});

test("接口识别覆盖普通、WBI 和番剧变体，排除伪域名和查询参数里的路径", () => {
  const base = "https://www.bilibili.com/video/sample";
  for (const url of [
    "https://api.bilibili.com/x/player/wbi/playurl?cid=1",
    "/x/player/playurl",
    "//api.bilibili.com/pgc/player/web/playurl",
    "/pgc/player/web/v2/playurl/",
    "/x/player/playUrl/html5",
  ])
    assert.equal(isPlayUrl(url, base), true);
  for (const url of [
    "/x/player/playurlother",
    "/?redirect=/playurl",
    "https://evilbilibili.com/playurl",
    "https://api.bilibili.com.example.org/playurl",
  ]) {
    assert.equal(isPlayUrl(url, base), false);
  }
});

test("裸相对 playurl 仍要求完整路径段和 B 站解析基准", () => {
  const base = "https://www.bilibili.com/x/player/";
  for (const url of [
    "playurl",
    "playurl?cid=1",
    "playUrl#part",
    "playurl/html5",
    "./playurl",
  ]) {
    assert.equal(isPlayUrl(url, base), true, url);
    assert.equal(isPlayUrl(url, "https://example.org/x/player/"), false, url);
  }
  for (const url of [
    "playurlother",
    "otherplayurl",
    "?target=playurl",
    "playurl/../other",
  ]) {
    assert.equal(isPlayUrl(url, base), false, url);
  }
});

test("D5 默认端口按协议与基准合并，非默认端口保留，原始串不重编码", () => {
  for (const [scheme, port, base] of [
    ["https:", 443, "http:"],
    ["http:", 80, "https:"],
    ["", 443, "https:"],
    ["", 80, "http:"],
  ]) {
    const main = video.replace("https:", scheme).replace(ali, ali + ":" + port);
    const backup = overseas
      .replace("https:", scheme)
      .replace(AKAMAI, AKAMAI + ":" + port);
    const item = { baseUrl: main, backupUrl: [backup] };
    const tracks = rewritePlayInfo(
      { dash: { video: [item] } },
      "",
      base + "//www.bilibili.com/",
    );
    assert.deepEqual(candidates({ tracks }), HOSTS);
    assert.equal(tracks[0].primary, main);
    assert.equal(tracks[0].akamai, backup);
    assert.equal(
      switchUrl(main, alib, tracks[0]),
      video.replace("https:", scheme).replace(ali, alib),
    );
  }
  assert.equal(mediaHost(video.replace(ali, ali + ":4483")), ali + ":4483");
  assert.equal(mediaHost(video.replace(ali, ali + ":80")), ali + ":80");
  assert.equal(mediaHost(overseas.replace(AKAMAI, AKAMAI + ":4483")), "");
  assert.equal(mediaHost(overseas.replace(AKAMAI, AKAMAI + ":80")), "");
  assert.equal(
    switchUrl(video.replace(ali, ali + ":443"), ali),
    video.replace(ali, ali + ":443"),
  );
});

test("D6 只读备用字段、冻结和抛错轨道不妨碍其他可写地址", () => {
  const first = { baseUrl: video };
  Object.defineProperty(first, "backupUrl", { value: [audio] });
  const frozen = Object.freeze({ base_url: audio });
  const broken = {
    get baseUrl() {
      throw new Error("unavailable");
    },
  };
  const last = { baseUrl: audio, backup_url: [video] };
  Object.defineProperty(last, "baseUrl", { writable: false });
  const tracks = rewritePlayInfo(
    { dash: { video: [first, broken, last], audio: [frozen] } },
    alib,
  );
  assert.equal(first.baseUrl, video.replace(ali, alib));
  assert.deepEqual(first.backupUrl, [audio]);
  assert.deepEqual(last.backup_url, [video]);
  assert.equal(frozen.base_url, audio);
  assert.equal(last.baseUrl, audio);
  assert.equal(tracks.length, 3);
});
