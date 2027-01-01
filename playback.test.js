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
  cdnInfo,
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

test("普通路径内置 Host 优先，其他主机不凭域名猜测类型，首个地址决定同轨分类", () => {
  const edge = "edge.bilivideo.cn:4483";
  const tf = "upos-tf-all-ali.bilivideo.com";
  for (const [host, expected] of [
    ["upos-sz-mirrorbos.bilivideo.com", "商业CDN"],
    [AKAMAI, "商业CDN"],
    ["upos-bstar-mirrorcf1.bilivideo.com", "未知"],
    [tf, "商业CDN"],
    ["upos-tf-all-custom.bilivideo.com", "未知"],
    ["cn-hk-eq-bcache-01.bilivideo.com", "未知"],
    ["cn-edge.bilivideo.cn:80", "未知"],
    ["upos-sz-estgoss.bilivideo.com", "未知"],
    ["upos-sz-upcdnbda2.bilivideo.com", "未知"],
    ["edge.mcdn.bilivideo.cn:4483", "未知"],
    [edge, "未知"],
  ])
    assert.equal(cdnType(host), expected, host);
  const urls = (host, ...queries) =>
    queries.map((q) => "//" + host + "/v.m4s?" + q);
  assert.equal(cdnType(edge, urls(edge, "a=1&os=bcache")), "BCache");
  assert.equal(cdnType(edge, urls(edge, "os=upos")), "未知");
  assert.equal(cdnType(edge, urls(edge, "path=os=mcdn#os=mcdn")), "未知");
  assert.equal(cdnType(tf, urls(tf, "os=upos")), "商业CDN");
  assert.equal(cdnType(ali, urls(ali, "os=upos&os=mcdn")), "商业CDN");
  const conflict = urls(edge, "os=estgoss", "os=MCDN", "os=bcache");
  assert.equal(cdnType(edge, conflict), "ESTG");
  assert.equal(cdnType(edge, conflict.reverse()), "BCache");
  assert.equal(cdnType(edge, urls(edge, "", "os=ali")), "未知");
  assert.equal(cdnType(edge, urls(edge, "os=mcdn&os=ali")), "MCDN");
});

test("os 值忽略大小写，海外前缀先于商业前缀，ESTG 识别已知厂商", () => {
  const host = "edge.bilivideo.cn";
  for (const [os, type, vendor = ""] of [
    ["AliOVx", "海外CDN", "阿里云"],
    ["cosov", "海外CDN", "腾讯云"],
    ["HWOV2", "海外CDN", "华为云"],
    ["bdov1", "海外CDN", "百度云"],
    ["Akamai", "海外CDN", "Akamai"],
    ["ali", "商业CDN", "阿里云"],
    ["coso1bv", "商业CDN", "腾讯云"],
    ["hwbv", "商业CDN", "华为云"],
    ["BD1", "商业CDN", "百度云"],
    ["ESTGoss", "ESTG", "阿里云"],
    ["estgcos", "ESTG", "腾讯云"],
    ["estgobs", "ESTG", "华为云"],
    ["estgbos", "ESTG", "百度云"],
    ["estg", "ESTG", "未知"],
    ["estgother", "ESTG", "未知"],
    ["Bcache", "BCache"],
    ["M%43DN", "MCDN"],
    ["bcache1", "未知"],
    ["mcdn-2", "未知"],
    ["xali", "未知"],
    ["", "未知"],
  ]) {
    const url = "//" + host + "/v.m4s?os=" + os;
    assert.deepEqual(cdnInfo(host, url), { type, vendor }, os);
  }
});

test("普通路径的内置节点与 os 冲突时仍为商业CDN，海外组也按实际厂商标注", () => {
  const vendors = [
    ...Array(5).fill("阿里云"),
    ...Array(5).fill("腾讯云"),
    ...Array(8).fill("华为云"),
    ...Array(3).fill("百度云"),
    "Akamai",
    "阿里云",
    "百度云",
    "腾讯云",
    "华为云",
  ];
  assert.equal(HOSTS.length, vendors.length);
  for (const [i, host] of HOSTS.entries()) {
    for (const os of ["mcdn", "bcache", "akam", "estgcos", "ali", ""]) {
      assert.deepEqual(
        cdnInfo(host, "//" + host + "/v.m4s?os=" + os),
        {
          type: "商业CDN",
          vendor: vendors[i],
        },
        host,
      );
    }
  }
});

test("mcdn 域尾、IP 和陌生域名在普通路径按 os 定类，特殊路径统一为 MCDN", () => {
  for (const host of [
    "mcdn.bilivideo.com",
    "MCDN.BILIVIDEO.CN:8443",
    "a.b.mcdn.bilivideo.com:4483",
  ])
    assert.equal(cdnType(host), "未知", host);
  for (const host of [
    "x.mcdn.bilivideo.net",
    "192.0.2.8:8080",
    "edge-mcdn.bilivideo.cn",
    "mcdn.edge.bilivideo.cn",
    "mcdn.bilivideo.com.example.org",
    "other.example.org",
  ]) {
    const url = "//" + host + "/v1/resource?os=mcdn";
    assert.equal(cdnType(host, [url]), "MCDN", host);
    assert.equal(cdnType(host, [url.replace("=mcdn", "=cos")]), "MCDN");
    const plain = url.replace("v1/resource", "v.m4s");
    assert.equal(cdnType(host, [plain]), "MCDN");
    assert.equal(cdnType(host, [plain.replace("=mcdn", "=cos")]), "商业CDN");
  }
  assert.equal(cdnType("cn-mcdn.bilivideo.cn"), "未知");
});

const mcdn = "https://edge.mcdn.bilivideo.cn:4483/v1/resource?part=1&os=mcdn";
const ipStream = "http://192.0.2.8:8080/v1/resource/part?x=1";
const resourceSegment = "//edge.mcdn.bilivideo.com/v1/resource/part.m4s?x=2";
const otherMedia = "https://cn-edge.bilivideo.cn/stream.m4s?x=3&os=bcache";

test("路径前缀优先于内置厂商和伪造的 BCache、商业、海外、ESTG 参数", () => {
  const edge = "edge.mcdn.bilivideo.cn:8082";
  for (const host of [edge, "plain.bilivideo.com", ...HOSTS]) {
    for (const path of [
      "/v1/resource",
      "/V1/Resource/part.m4s",
      "/v1/resource.m4s",
    ]) {
      for (const query of [
        "",
        "?os=bcache",
        "?os=ali",
        "?os=cosov",
        "?os=akam",
        "?os=estgoss",
      ]) {
        const url = "//" + host + path + query;
        assert.deepEqual(cdnInfo(host, url), { type: "MCDN", vendor: "" });
      }
    }
  }
  for (const path of [
    "/v.m4s?os=bcache&to=/v1/resource",
    "/other/v1/resource.m4s?os=bcache",
  ]) {
    const url = "https://" + edge + path;
    const tracks = rewritePlayInfo({ durl: [{ url }] }, "");
    assert.equal(tracks[0].nodes.get(edge).type, "BCache");
    assert.ok(candidates({ tracks }).includes(edge));
    assert.equal(sampleFor(tracks, edge), url);
  }
});

test("伪造 os=bcache 的主流提升同轨合格地址，无替代时即使锁定也原样保留", () => {
  const host = "edge.mcdn.bilivideo.cn:8082";
  const source = "https://" + host + "/v1/resource?os=bcache";
  const unknown = "//other.bilivideo.cn/u.m4s";
  const estg = "//storage.bilivideo.cn/e.m4s?os=estgcos";
  for (const target of ["", host, alib]) {
    const item = {
      baseUrl: source,
      backupUrl: [unknown, estg, otherMedia, video],
    };
    const part = { url: source, backup_url: [unknown, source, unknown] };
    const before = structuredClone(part);
    const tracks = rewritePlayInfo(
      { dash: { video: [item] }, durl: [part] },
      target,
    );
    assert.equal(
      item.baseUrl,
      target === alib ? video.replace(ali, alib) : video,
    );
    const tail = [otherMedia, estg, source, unknown];
    assert.deepEqual(item.backupUrl, target === alib ? [video, ...tail] : tail);
    assert.deepEqual(part, before);
    assert.equal(tracks[1].preferred, "");
    assert.ok(!candidates({ tracks }).includes(host));
    assert.equal(sampleFor(tracks, host), "");
  }
});

test("同轨两种下发顺序都按路径定类，去重仍保留首次完整地址和同级次序", () => {
  const host = "mixed.bilivideo.cn";
  const normal = "https://" + host + "/first.m4s?os=hwov";
  const special =
    "//" + host.toUpperCase() + ":443/v1/resource/part.m4s?os=ali";
  const unknown = "//odd.bilivideo.cn/u.m4s";
  for (const [first, later] of [
    [normal, special],
    [special, normal],
  ]) {
    const item = {
      baseUrl: first,
      backupUrl: [unknown, otherMedia],
      backup_url: [later],
    };
    const tracks = rewritePlayInfo({ dash: { video: [item] } }, host);
    assert.equal(cdnType(host, [first, later]), "MCDN");
    assert.equal(tracks[0].nodes.get(host).type, "MCDN");
    assert.equal(item.baseUrl, otherMedia);
    assert.deepEqual(item.backupUrl, [first, unknown]);
    assert.deepEqual(item.backup_url, item.backupUrl);
    assert.ok(!candidates({ tracks }).includes(host));
    assert.equal(
      sampleFor(tracks, ali),
      otherMedia.replace("cn-edge.bilivideo.cn", ali),
    );
  }
});

test("前后轨道共享路径证据，内置与动态锁定都失效，非默认端口和下一份数据独立", () => {
  for (const host of ["mixed.bilivideo.cn", ali]) {
    const plain = "https://" + host + "/normal.m4s?os=bd";
    const port = host + ":8082";
    const separate = plain.replace(host, port);
    const special =
      "http://" + host.toUpperCase() + ":80/v1/resource?os=estgobs";
    for (const reverse of [false, true]) {
      const mixed = { baseUrl: plain, backup_url: [otherMedia] };
      const evidence = { base_url: special };
      const [v, a] = reverse ? [evidence, mixed] : [mixed, evidence];
      const part = { url: separate };
      const data = {
        result: {
          video_info: {
            dash: { video: [v], flac: { audio: a } },
            durl: [part],
          },
        },
      };
      const tracks = rewritePlayInfo(data, host);
      assert.equal(mixed.baseUrl, otherMedia);
      assert.deepEqual(mixed.backup_url, [plain]);
      assert.deepEqual(evidence, { base_url: special });
      assert.equal(part.url, separate);
      assert.ok(
        tracks.slice(0, 2).every((t) => t.nodes.get(host).type === "MCDN"),
      );
      assert.ok(!candidates({ tracks }).includes(host));
      assert.ok(candidates({ tracks }).includes(port));
      assert.equal(sampleFor(tracks, host), "");
      assert.equal(switchUrl(otherMedia, host, tracks[0]), otherMedia);
    }
    const clean = rewritePlayInfo({ durl: [{ url: plain }] }, "");
    assert.ok(candidates({ tracks: clean }).includes(host));
    assert.equal(sampleFor(clean, host), plain);
  }
});

test("单独取出未出现目标的轨道时，其他轨道的特殊路径仍能否决内置目标", () => {
  const special = "//" + alib + "/v1/resource?os=bcache";
  const item = { baseUrl: video };
  const tracks = rewritePlayInfo(
    {
      dash: { video: [item], audio: [{ baseUrl: special }] },
    },
    alib,
  );
  assert.equal(item.baseUrl, video);
  const [track] = tracks;
  assert.equal(switchUrl(video, alib, track), video);
  for (const subset of [tracks, [track]]) {
    assert.ok(!candidates({ tracks: subset }).includes(alib));
    assert.equal(sampleFor(subset, alib), "");
    assert.equal(sampleFor(subset, cos), video.replace(ali, cos));
  }
  assert.ok(
    !candidates({ tracks: [{ urls: [video] }, { urls: [special] }] }).includes(
      alib,
    ),
  );
});

test("锁定其他普通节点时避开跨轨命中特殊路径的普通模板，保留原主作为回退", () => {
  const special = "//" + ali + "/v1/resource?os=bcache";
  const item = { baseUrl: video, backupUrl: [otherMedia] };
  const tracks = rewritePlayInfo(
    {
      dash: { video: [item], dolby: { audio: [{ baseUrl: special }] } },
    },
    alib,
  );
  assert.equal(item.baseUrl, otherMedia.replace("cn-edge.bilivideo.cn", alib));
  assert.deepEqual(item.backupUrl, [otherMedia, video]);
  assert.equal(tracks[0].regular, otherMedia);
  assert.equal(sampleFor(tracks, alib), item.baseUrl);
});

test("各清晰度、视频、音频、杜比、无损和 durl 独立回退，未锁定也整理回退顺序", () => {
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
  const unlocked = structuredClone(data);
  rewritePlayInfo(unlocked, "");
  assert.deepEqual(unlocked, {
    dash: {
      video: [
        { baseUrl: video, backupUrl: [otherMedia, mcdn] },
        { baseUrl: otherMedia, backupUrl: [] },
      ],
      audio: [{ base_url: audio, backup_url: [overseas, ipStream] }],
      dolby: { audio: [{ baseUrl: audio, backup_url: [mcdn] }] },
      flac: { audio: { base_url: video, backupUrl: [ipStream] } },
    },
    durl: [part],
  });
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

test("商业与海外同级，MCDN 与未知同级，按 Host 首次去重并同步双字段", () => {
  const tf = "//upos-tf-all-tx.bilivideo.com/v.m4s?os=mcdn";
  const estg = "https://edge.bilivideo.com/video.m4s?os=estgoss";
  const peer = "https://edge-mcdn.bilivideo.com/part.m4s?os=mcdn";
  const otherPort = video.replace(ali, ali + ":4483");
  const duplicate = video
    .replace(ali, ali.toUpperCase() + ":443")
    .replace("test", "later");
  const locked = video.replace(ali, alib + ":443");
  const item = {
    baseUrl: video,
    backupUrl: [peer, estg, overseas, mcdn, duplicate, locked],
    backup_url: [otherMedia, otherPort, ipStream, tf, overseas + "&again=1"],
  };
  rewritePlayInfo({ dash: { video: [item] } }, alib);
  const expected = [
    video,
    overseas,
    tf,
    otherMedia,
    estg,
    peer,
    mcdn,
    otherPort,
    ipStream,
  ];
  assert.equal(item.baseUrl, video.replace(ali, alib));
  assert.deepEqual(item.backupUrl, expected);
  assert.deepEqual(item.backup_url, expected);
});

test("无替代时特殊路径与陌生域名原样回退，不能当作普通模板或扩大锁定范围", () => {
  const foreign = "https://edge.example.org/part.m4s";
  const foreignResource = "https://cache.example.org/v1/resource";
  const resource = "https://odd.bilivideo.com/v1/resource/part.m4s";
  const item = {
    baseUrl: resource,
    backupUrl: [foreign, mcdn, foreignResource],
  };
  const tracks = rewritePlayInfo({ dash: { video: [item] } }, alib);
  assert.equal(item.baseUrl, resource);
  assert.deepEqual(item.backupUrl, [foreign, mcdn, foreignResource]);
  assert.equal(sampleFor(tracks, alib), "");
  assert.ok(!candidates({ tracks }).includes("edge.example.org"));
  assert.ok(!candidates({ tracks }).includes("cache.example.org"));
  const promoted = { baseUrl: resource, backup_url: [foreign, video] };
  rewritePlayInfo({ dash: { video: [promoted] } }, alib);
  assert.equal(promoted.baseUrl, video.replace(ali, alib));
  assert.deepEqual(promoted.backup_url, [video, resource, foreign]);
});

test("Akamai 备用中的特殊路径仍为 MCDN，无合格替代时不提升、不锁定、不测速", () => {
  const special = "https://" + AKAMAI + "/v1/resource/part.m4s";
  const item = { baseUrl: ipStream, backupUrl: [special] };
  const tracks = rewritePlayInfo({ dash: { audio: [item] } }, AKAMAI);
  assert.equal(item.baseUrl, ipStream);
  assert.deepEqual(item.backupUrl, [special]);
  assert.ok(!candidates({ tracks }).includes(AKAMAI));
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

test("特殊主流提升同轨商业CDN，锁定后使用同轨普通模板，保留原始来源和签名格式", () => {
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
    const tail = source === mcdn ? [source] : [source, mcdn];
    for (const target of [
      "",
      "invalid",
      "192.0.2.8:8080",
      "edge.mcdn.bilivideo.net",
    ]) {
      const copy = structuredClone(data);
      const tracks = rewritePlayInfo(copy, target);
      assert.deepEqual(copy.dash.video[0], {
        baseUrl: video,
        backupUrl: [otherMedia, ...tail],
        backup_url: [otherMedia, ...tail],
      });
      assert.equal(tracks[0].urls[0], source);
      assert.equal(tracks[0].regular, video);
      assert.equal(sampleFor(tracks, alib), video.replace(ali, alib));
      assert.ok(!candidates({ tracks, locked: target }).includes(target));
    }
    const [track] = rewritePlayInfo(data, alib);
    assert.equal(track.urls[0], source);
    assert.equal(item.baseUrl, video.replace(ali, alib));
    const expected = [video, otherMedia, ...tail];
    assert.deepEqual(item.backupUrl, expected);
    assert.deepEqual(item.backup_url, expected);
    assert.equal(data.cover, source);
    assert.deepEqual(data.ads, initial.ads);
  }
});

test("特殊主流不借用其他轨道，缺锁定模板时仍优先提升同轨四类备用", () => {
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
    assert.ok(!("backupUrl" in videoTracks[0]));
    assert.equal(tracks[0].regular, undefined);
    assert.equal(sampleFor([tracks[0]], alib), "");
    assert.equal(sampleFor([tracks[0]], AKAMAI), "");
    assert.equal(videoTracks[1].baseUrl, overseas);
    assert.deepEqual(videoTracks[1].backup_url, [mcdn]);
    assert.equal(sampleFor([tracks[1]], alib), "");
    assert.equal(
      videoTracks[2].baseUrl,
      target === AKAMAI
        ? otherMedia
        : otherMedia.replace("cn-edge.bilivideo.cn", alib),
    );
    assert.deepEqual(
      videoTracks[2].backupUrl,
      target === AKAMAI ? [ipStream] : [otherMedia, ipStream],
    );
  }
});

test("durl 主流使用同轨普通模板，只有未命中节点的普通分片不改写、不测速", () => {
  const ordinary = "https://edge.mcdn.bilivideo.cn:4483/plain.m4s?os=mcdn";
  const mp4 = video.replace(".m4s", ".mp4");
  const durl = [
    { url: ipStream, backup_url: [ordinary, mp4] },
    { url: ordinary, backupUrl: [mcdn] },
  ];
  const tracks = rewritePlayInfo({ result: { durl } }, alib);
  assert.equal(durl[0].url, mp4.replace(ali, alib));
  assert.equal(durl[1].url, ordinary);
  assert.deepEqual(durl[0].backup_url, [mp4, ipStream, ordinary]);
  assert.deepEqual(durl[1].backupUrl, [mcdn]);
  assert.equal(sampleFor([tracks[0]], alib), "");
  assert.equal(sampleFor(tracks, alib), "");
});

test("陌生域名的已登记资源可替代，无效 IP 和伪装的资源路径不触发替换", () => {
  for (const host of ["edge.mcdn.bilivideo.cn.example.org", "example.org"]) {
    const item = {
      baseUrl: "https://" + host + "/v1/resource",
      backupUrl: [video],
    };
    rewritePlayInfo({ dash: { video: [item] } }, alib);
    assert.equal(item.baseUrl, video.replace(ali, alib));
    assert.deepEqual(item.backupUrl, [
      video,
      "https://" + host + "/v1/resource",
    ]);
  }
  for (const url of [
    "https://999.0.2.1/v1/resource",
    "https://192.0.2.1:99999/v1/resource",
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

test("未锁定时只列内置与当前可锁定节点，原始 os 参数可命中动态节点", () => {
  const extra = "edge.example.bilivideo.cn:4483";
  const locked = "another.bilivideo.com";
  const input = {
    result: {
      dash: {
        audio: [
          null,
          {
            baseUrl: audio,
            backup_url: [
              audio,
              video.replace(ali, extra).replace("#part", "&os=estgoss#part"),
              "invalid",
            ],
          },
        ],
      },
    },
  };
  const before = structuredClone(input);
  const tracks = rewritePlayInfo(input, "");
  assert.deepEqual(input.result.dash.audio[1].backup_url, [
    before.result.dash.audio[1].backup_url[1],
  ]);
  const hosts = candidates({ tracks, locked });
  assert.equal(HOSTS.length, 26);
  assert.equal(hosts.length, HOSTS.length + 1);
  assert.deepEqual(new Set(hosts), new Set([...HOSTS, extra]));
  assert.equal(sampleFor(tracks, extra), audio.replace(cos, extra));
  assert.deepEqual(rewritePlayInfo(null, ali), []);
  assert.deepEqual(rewritePlayInfo({ data: { durl: [null, {}] } }, ali), []);
});

test("动态 .cn 四类主机仍可选、锁定和取样，未命中主机与相似域名不获授权", () => {
  const allowed = [
    "cn-edge.bilivideo.cn:4483",
    "upos-sz-mirroredge.bilivideo.cn",
    "upos-tf-all-edge.bilivideo.cn",
    "edge.bilivideo.cn",
  ];
  const excluded = [
    "edge.mcdn.bilivideo.cn",
    "cn-edge.bilivideo.cn.example.org",
    "upos-sz-mirrorother.akamaized.net",
    "cn-edge.acgvideo.com",
  ];
  const item = {
    baseUrl: audio,
    backupUrl: [...allowed, ...excluded].map(
      (host, i) =>
        "https://" +
        host +
        "/sample.m4s?os=" +
        (["bcache", "bdov", "cos", "estgoss", "mcdn"][i] ?? "ali"),
    ),
  };
  const tracks = rewritePlayInfo({ dash: { audio: [item] } }, "");
  assert.deepEqual(
    candidates({ tracks }),
    HOSTS.concat(allowed.slice().sort()),
  );
  for (const host of allowed) {
    assert.equal(sampleFor(tracks, host), audio.replace(cos, host));
    assert.equal(switchUrl(audio, host, tracks[0]), audio.replace(cos, host));
  }
  for (const host of excluded) {
    assert.equal(sampleFor(tracks, host), "");
    assert.equal(switchUrl(audio, host, tracks[0]), audio);
  }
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
  const a = "cn-a.bilivideo.cn:4483",
    m = "cn-m.bilivideo.com",
    z = "cn-z.bilivideo.com";
  const urls = [
    overseas,
    audio,
    video.replace(ali, z).replace("#part", "&os=ali#part"),
    video.replace(ali, a).replace("#part", "&os=bcache#part"),
    audio.replace(cos, z) + "?os=estgoss",
  ];
  assert.deepEqual(candidates({ tracks: [], locked: "invalid" }), expected);
  for (const order of [urls, urls.slice().reverse()]) {
    const tracks = [{ urls: order }];
    assert.deepEqual(candidates({ tracks, locked: m }), [...expected, a, z]);
    for (const locked of [cos, z, ""]) {
      assert.deepEqual(candidates({ tracks, locked }), [...expected, a, z]);
    }
  }
});

test("接口识别覆盖普通、WBI 和番剧变体，排除伪域名和查询参数里的路径", () => {
  const base = "https://www.bilibili.com/video/sample";
  for (const url of [
    "https://api.bilibili.com/x/player/wbi/playurl?cid=1",
    "http://api.bilibili.com/x/player/playurl",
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
    "ftp://api.bilibili.com/x/player/playurl",
    "wss://api.bilibili.com/playurl",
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

test("默认保留合格主流，MCDN 与未知主流按同轨优先级提升，相同优先级保持原序", () => {
  const abroad = "//edge.bilivideo.cn/o.m4s?os=cosov";
  const estg = "//other.bilivideo.cn/e.m4s?os=estg";
  for (const top of [[video, abroad], [abroad, video], [video], [abroad], []]) {
    for (const lower of [[otherMedia, estg], [estg]]) {
      const ordered = [...top, ...lower];
      const backups = [...lower].reverse().concat(top);
      const item = {
        baseUrl: mcdn,
        base_url: ipStream,
        backupUrl: [ipStream, ...backups],
        backup_url: [mcdn, ...backups],
      };
      const kept = { baseUrl: estg, backupUrl: [abroad, mcdn, video] };
      rewritePlayInfo({ dash: { video: [item, kept] } }, "");
      assert.equal(item.baseUrl, ordered[0]);
      assert.equal(item.base_url, ordered[0]);
      assert.deepEqual(item.backupUrl, [...ordered.slice(1), mcdn, ipStream]);
      assert.deepEqual(item.backup_url, item.backupUrl);
      assert.deepEqual(kept, {
        baseUrl: estg,
        backupUrl: [abroad, video, mcdn],
      });
    }
  }
});

test("同轨首个 Host 地址定类，后续 os 不能改变主流提升、去重、候选或样本", () => {
  const host = "cn-first.bilivideo.cn";
  const first = "https://" + host + "/first.m4s";
  const later = "https://" + host.toUpperCase() + ":443/later.m4s?os=hw";
  const item = {
    baseUrl: first,
    backupUrl: [later, otherMedia],
    backup_url: [later],
  };
  const tracks = rewritePlayInfo({ dash: { video: [item] } }, host);
  assert.equal(item.baseUrl, otherMedia);
  assert.deepEqual(item.backupUrl, [first]);
  assert.deepEqual(item.backup_url, [first]);
  assert.deepEqual(candidates({ tracks }), [...HOSTS, "cn-edge.bilivideo.cn"]);
  assert.equal(sampleFor(tracks, host), "");
  assert.equal(
    sampleFor(tracks, ali),
    otherMedia.replace("cn-edge.bilivideo.cn", ali),
  );
});

test("下发的陌生域名可凭 os 保留或提升原地址，但不可锁定、测速或充当模板", () => {
  const host = "odd.example.org";
  const foreign = "https://" + host + "/v.m4s?os=bd";
  const item = { baseUrl: mcdn, backupUrl: [otherMedia, foreign] };
  const kept = { baseUrl: foreign, backupUrl: [video] };
  const tracks = rewritePlayInfo({ dash: { video: [item, kept] } }, host);
  assert.equal(item.baseUrl, foreign);
  assert.equal(kept.baseUrl, foreign);
  assert.deepEqual(item.backupUrl, [otherMedia, mcdn]);
  assert.ok(!candidates({ tracks }).includes(host));
  assert.equal(sampleFor(tracks, host), "");
  assert.equal(
    sampleFor(tracks, ali),
    otherMedia.replace("cn-edge.bilivideo.cn", ali),
  );
});

test("无替代轨道在未锁定和有效锁定下均保留双主备、空值、重复、字段缺失和顺序", () => {
  const odd = "//odd.bilivideo.com/test.m4s";
  for (const target of ["", alib, AKAMAI]) {
    const data = {
      dash: {
        video: [
          {
            baseUrl: odd,
            base_url: ipStream,
            backupUrl: [mcdn, odd, ipStream, odd],
            backup_url: [odd, mcdn],
          },
        ],
        audio: [{ baseUrl: ipStream, backup_url: null }],
        dolby: { audio: [{ base_url: mcdn }] },
        flac: { audio: { baseUrl: odd, backupUrl: [] } },
      },
      durl: [{ url: mcdn, backup_url: [ipStream] }, { url: odd }],
    };
    const before = structuredClone(data);
    const originalChain = data.dash.video[0].backupUrl;
    const tracks = rewritePlayInfo(data, target);
    assert.deepEqual(data, before);
    assert.equal(data.dash.video[0].backupUrl, originalChain);
    assert.equal(sampleFor(tracks, ali), "");
    assert.deepEqual(
      candidates({ tracks, locked: "odd.bilivideo.com" }),
      HOSTS,
    );
  }
});

test("未命中节点不能作为锁定或测速目标，原始 os 命中只在有依据时有效", () => {
  const odd = "odd.bilivideo.com";
  const edge = "edge.bilivideo.cn";
  const backup = "//" + edge + "/v.m4s?os=bcache";
  for (const host of [odd, "edge.mcdn.bilivideo.cn:4483", "edge.example.org"]) {
    const item = { baseUrl: video, backupUrl: [mcdn, backup] };
    const tracks = rewritePlayInfo({ dash: { video: [item] } }, host);
    assert.equal(item.baseUrl, video);
    assert.deepEqual(item.backupUrl, [backup, mcdn]);
    assert.equal(switchUrl(video, host), video);
    assert.equal(sampleFor(tracks, host), "");
    assert.deepEqual(candidates({ tracks, locked: host }), [...HOSTS, edge]);
  }
  const item = { baseUrl: video, backupUrl: [backup] };
  rewritePlayInfo({ dash: { video: [item] } }, edge);
  assert.equal(item.baseUrl, video.replace(ali, edge));
  assert.deepEqual(item.backupUrl, [video]);
  const fresh = { baseUrl: video };
  rewritePlayInfo({ dash: { video: [fresh] } }, edge);
  assert.equal(fresh.baseUrl, video);
});
