"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  HOSTS,
  AKAMAI,
  probe,
  rank,
  benchmark,
  candidates,
  rewritePlayInfo,
} = require("./BiliPin.user.js");

const url = `https://${HOSTS[0]}/video.m4s?part=1&x=a%2fb+z&x=2`;
const size = 4 * 1024 * 1024;
const interval = "bytes=0-4194303";
const contentRange = "bytes 0-4194303/50000000";
const headers = () => new Headers({ "Content-Range": contentRange });
const failedFetch = async () => {
  throw new TypeError("模拟跨域错误");
};
const tracks = rewritePlayInfo(
  { data: { dash: { video: [{ baseUrl: url }] } } },
  "",
);

test("单轮固定 4 MiB，保留查询参数，禁用缓存，吞吐包含首字节等待时间", async () => {
  let time = 0;
  const requests = [];
  const options = {
    now: () => time,
    async fetch(input, init) {
      requests.push({ input, init });
      time += 80;
      return {
        status: 206,
        headers: headers(),
        arrayBuffer() {
          time += 320;
          return { byteLength: size };
        },
      };
    },
  };
  const result = await probe(url + "#fragment", options);
  assert.equal(requests.length, 1);
  const { input, init } = requests[0];
  assert.ok(input.startsWith(url + "&_cdn_test="));
  assert.equal(init.headers.Range, interval);
  assert.equal(init.cache, "no-store");
  assert.equal(init.credentials, "omit");
  assert.deepEqual(result, {
    method: "Fetch",
    ok: true,
    bytes: size,
    elapsed: 400,
    ttfb: 80,
    mbps: size / 400 / 1000,
  });
  await probe(url, options);
  assert.notEqual(requests[1].input, input);
});

test("短文件按实际字节和完整耗时计算，允许完整文件的 206 响应", async () => {
  let time = 0;
  const result = await probe(url, {
    now: () => time,
    async fetch() {
      time += 250;
      return new Response(new Uint8Array(500000), {
        status: 206,
        headers: {
          "Content-Range": "bytes 0-499999/500000",
          "Content-Length": "500000",
        },
      });
    },
  });
  assert.equal(result.bytes, 500000);
  assert.equal(result.mbps, 2);
});

test("HTTP 拒绝、忽略 Range、错位、截断或长度不符均失败，不重试 HTTP 错误", async () => {
  let retries = 0;
  for (const [status, value, count, length, reason] of [
    [403, null, 0, null, "HTTP 403"],
    [200, null, 0, null, "未支持 Range"],
    [206, "bytes 0-19/*", 20, null, "Content-Range 格式错误"],
    [206, "bytes 1-20/21", 20, null, "Content-Range 与请求不符"],
    [206, "bytes 0-19/1000", 20, null, "Content-Range 与请求不符"],
    [206, "bytes 0-19/18", 20, null, "Content-Range 与请求不符"],
    [206, contentRange, 10, "10", "响应长度声明不符"],
    [206, contentRange, 10, null, "实收字节数不符"],
    [206, contentRange, 0, null, "空响应"],
  ]) {
    const result = await probe(url, {
      async fetch() {
        const h = new Headers();
        if (value) h.set("Content-Range", value);
        if (length) h.set("Content-Length", length);
        return new Response(new Uint8Array(count), { status, headers: h });
      },
      gm(details) {
        retries++;
        details.onerror();
      },
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, reason);
  }
  assert.equal(retries, 0);
});

test("瞬时返回不换算成极高速度", async () => {
  const result = await probe(url, {
    now: () => 0,
    fetch: async () => ({
      status: 206,
      headers: headers(),
      arrayBuffer: () => ({ byteLength: size }),
    }),
  });
  assert.equal(result.ok, false);
  assert.equal(result.mbps, undefined);
  assert.match(result.reason, /耗时过短/);
});

test("跨域读不到 Content-Range 或请求失败时仅降级一次，晚到的 GM 进度不放大吞吐", async () => {
  for (const missingHeader of [true, false]) {
    let time = 0;
    const requests = [];
    const result = await probe(url, {
      now: () => time,
      async fetch(input) {
        requests.push(input);
        time += 100;
        return missingHeader
          ? new Response(null, { status: 206 })
          : failedFetch();
      },
      gm(details) {
        requests.push(details.url);
        assert.equal(details.anonymous, true);
        assert.equal(details.headers.Referer, "https://www.bilibili.com/");
        assert.equal(details.headers.Range, interval);
        assert.match(details.headers["Cache-Control"], /no-store/);
        time += 499;
        details.onprogress({ loaded: size - 1, total: size });
        time++;
        details.onload({
          status: 206,
          response: { byteLength: size },
          responseHeaders: `Content-Length: ${size}\r\nCONTENT-RANGE: ${contentRange}\r\n`,
        });
      },
    });
    assert.equal(requests.length, 2);
    assert.notEqual(requests[0], requests[1]);
    assert.equal(result.method, "GM");
    assert.equal(
      result.fallback,
      missingHeader ? "无法读取 Content-Range" : "网络或跨域错误",
    );
    assert.equal(result.elapsed, 500);
    assert.equal(result.mbps, size / 500 / 1000);
  }
});

test("候选全量跨域失败时只向对应节点匿名降级一次，包含动态 .cn BCache 和指定 Akamai", async () => {
  const dynamic = "cn-edge.bilivideo.cn:4483";
  const tracks = rewritePlayInfo(
    {
      dash: {
        video: [
          {
            baseUrl: url,
            backupUrl: [
              "https://" + dynamic + "/edge.m4s?os=bcache",
              "https://" + AKAMAI + "/overseas.m4s",
              "https://edge.mcdn.bilivideo.cn/other.m4s?os=mcdn",
              "https://cn-edge.bilivideo.cn.example.org/other.m4s?os=cos",
            ],
          },
        ],
      },
    },
    "",
  );
  const hosts = candidates({ tracks });
  const requests = [];
  const results = [];
  let time = 0;
  await benchmark(
    hosts,
    tracks,
    {
      signal: new AbortController().signal,
      now: () => time,
      async fetch(input, init) {
        requests.push([
          "Fetch",
          new URL(input).host,
          init.credentials,
          init.headers.Range,
        ]);
        return failedFetch();
      },
      gm(details) {
        const parsed = new URL(details.url);
        requests.push([
          "GM",
          parsed.host,
          details.anonymous,
          details.headers.Range,
        ]);
        assert.equal(parsed.protocol, "https:");
        assert.equal(
          parsed.pathname,
          parsed.host === AKAMAI ? "/overseas.m4s" : "/video.m4s",
        );
        assert.equal(details.method, "GET");
        time += 500;
        details.onload({
          status: 206,
          response: { byteLength: size },
          responseHeaders: "Content-Range: " + contentRange,
        });
      },
    },
    (host, result) => results.push([host, result.ok, result.method]),
  );
  const expected = [...HOSTS, dynamic];
  assert.deepEqual(hosts, expected);
  assert.deepEqual(
    requests,
    expected.flatMap((host) => [
      ["Fetch", host, "omit", interval],
      ["GM", host, true, interval],
    ]),
  );
  assert.deepEqual(
    results,
    expected.map((host) => [host, true, "GM"]),
  );
});

test("GM 无响应头事件时延迟未知，有事件时单独记录，不影响吞吐", async () => {
  for (const hasEvent of [true, false]) {
    let time = 0;
    const result = await probe(url, {
      fetch: failedFetch,
      now: () => time,
      gm(details) {
        time += 50;
        if (hasEvent)
          details.onreadystatechange({ readyState: 2, status: 206 });
        time += 350;
        details.onload({
          status: 206,
          responseHeaders: "Content-Range: " + contentRange,
          response: { byteLength: size },
        });
      },
    });
    assert.equal(result.ttfb, hasEvent ? 50 : null);
    assert.equal(result.elapsed, 400);
  }
});

test("GM 同样校验状态、区间、长度与实收字节数", async () => {
  for (const [status, raw, count] of [
    [200, "", size],
    [206, "", size],
    [206, "Content-Range: bytes 0-99/10000", 100],
    [206, "Content-Range: " + contentRange + "\nContent-Length: 30", size],
    [206, "Content-Range: " + contentRange, size - 1],
  ]) {
    let time = 0;
    const result = await probe(url, {
      fetch: failedFetch,
      now: () => time,
      gm(details) {
        time += 500;
        details.onload({
          status,
          responseHeaders: raw,
          response: { byteLength: count },
        });
      },
    });
    assert.equal(result.ok, false);
    assert.equal(result.method, "GM");
  }
});

test("超时覆盖响应体下载，终止 Fetch 并忽略晚到的数据", async () => {
  let signal, finish;
  const result = await probe(url, {
    timeout: 12,
    fetch: async (_, init) => {
      signal = init.signal;
      return {
        status: 206,
        headers: headers(),
        arrayBuffer: () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      };
    },
  });
  assert.equal(signal.aborted, true);
  assert.deepEqual(result, { method: "Fetch", ok: false, reason: "超时" });
  finish(new ArrayBuffer(10));
});

test("206 未声明长度且传输超量时，按流计数并立即中止", async () => {
  let signal,
    reads = 0;
  const result = await probe(url, {
    fetch: async (_, init) => {
      signal = init.signal;
      const reader = {
        async read() {
          reads++;
          return { done: false, value: { byteLength: size / 2 + 1 } };
        },
      };
      return {
        status: 206,
        headers: headers(),
        body: { getReader: () => reader },
      };
    },
  });
  assert.equal(reads, 2);
  assert.equal(result.reason, "响应超出范围");
  assert.equal(signal.aborted, true);
});

test("取消与 GM 超时均停止传输，重复回调只报告一次", async () => {
  for (const cancel of [true, false]) {
    const controller = new AbortController();
    let aborted = 0;
    const result = await probe(url, {
      timeout: 12,
      signal: controller.signal,
      fetch: failedFetch,
      gm(details) {
        if (cancel) queueMicrotask(() => controller.abort());
        return {
          abort() {
            aborted++;
            details.onabort();
          },
        };
      },
    });
    assert.equal(aborted, 1);
    assert.equal(result.method, "GM");
    assert.equal(result.reason, cancel ? "已取消" : "超时");
  }
});

test("无 GM 权限、GM 抛错和 GM 返回失败均可结束", async () => {
  assert.equal(
    (await probe(url, { fetch: failedFetch })).reason,
    "网络或跨域错误",
  );
  const denied = await probe(url, {
    fetch: failedFetch,
    gm: () => {
      throw new Error();
    },
  });
  assert.equal(denied.reason, "请求不可用");
  const refused = await probe(url, {
    fetch: failedFetch,
    gm: (d) => d.onload({ status: 403 }),
  });
  assert.equal(refused.reason, "HTTP 403");
});

test("特殊 MCDN 主流优先用同轨商业CDN分片测速，跳过没有模板的轨道", async () => {
  const special =
    "https://edge.mcdn.bilivideo.cn:4483/v1/resource/part.m4s?part=3&os=mcdn";
  const other = "https://cn-edge.bilivideo.com/other.m4s?os=bcache";
  const data = {
    dash: { video: [{ baseUrl: special, backupUrl: [other, url] }] },
  };
  const requests = [];
  let time = 0;
  const options = {
    signal: new AbortController().signal,
    now: () => time,
    async fetch(input) {
      requests.push(input);
      time += 500;
      return {
        status: 206,
        headers: headers(),
        arrayBuffer: () => ({ byteLength: size }),
      };
    },
  };
  const hosts = [HOSTS[1], HOSTS[2]];
  await benchmark(
    hosts,
    rewritePlayInfo(data, HOSTS[3]),
    options,
    (_, result) => assert.ok(result.ok),
  );
  assert.equal(requests.length, 2);
  requests.forEach((input, i) =>
    assert.ok(
      input.startsWith(url.replace(HOSTS[0], hosts[i]) + "&_cdn_test="),
    ),
  );
  const noTemplate = rewritePlayInfo({ durl: [{ url: special }] }, "");
  await benchmark(hosts, noTemplate, options, (_, result) =>
    assert.equal(result.reason, "无普通分片"),
  );
  assert.equal(requests.length, 2);
});

test("26 个节点各测一次，串行合计 104 MiB，保留同轨 Akamai 签名", async () => {
  const backup = url.replace(HOSTS[0], AKAMAI);
  const withBackup = rewritePlayInfo(
    { dash: { video: [{ baseUrl: url, backupUrl: [backup] }] } },
    "",
  );
  const requests = [];
  const results = [];
  let active = 0,
    peak = 0,
    time = 0;
  await benchmark(
    HOSTS,
    withBackup,
    {
      signal: new AbortController().signal,
      now: () => time,
      async fetch(input, init) {
        requests.push({ input, range: init.headers.Range });
        peak = Math.max(++active, peak);
        await new Promise((resolve) => setImmediate(resolve));
        active--;
        time += 500;
        return {
          status: 206,
          headers: headers(),
          arrayBuffer: () => ({ byteLength: size }),
        };
      },
    },
    (_, result) => results.push(result),
  );
  assert.equal(peak, 1);
  assert.deepEqual(
    requests.map((r) => new URL(r.input).host),
    HOSTS,
  );
  assert.ok(requests.every((r) => r.range === interval));
  assert.equal(
    requests.find((r) => new URL(r.input).host === AKAMAI).input,
    backup,
  );
  assert.equal(
    results.reduce((sum, r) => sum + r.bytes, 0),
    104 * 1024 * 1024,
  );
});

test("没有备用地址时跳过 Akamai，取消后不降级、不请求下一节点", async () => {
  const controller = new AbortController();
  const reports = [];
  let requests = 0;
  await benchmark(
    [AKAMAI, ...HOSTS],
    tracks,
    {
      signal: controller.signal,
      fetch() {
        requests++;
        controller.abort();
        return failedFetch();
      },
      gm() {
        requests++;
      },
    },
    (host, result) => reports.push([host, result.reason]),
  );
  assert.equal(requests, 1);
  assert.deepEqual(reports, [[AKAMAI, "无 Akamai 备用地址"]]);
});

test("按吞吐降序、延迟升序排列，未测与失败排在后面", () => {
  const results = {
    a: { ok: false },
    b: { ok: true, mbps: 1, ttfb: 2 },
    c: { ok: true, mbps: 3, ttfb: 20 },
    d: { ok: true, mbps: 3, ttfb: 1 },
  };
  assert.deepEqual(rank(["a", "b", "c", "d", "e"], results), [
    "d",
    "c",
    "b",
    "e",
    "a",
  ]);
});

async function compareTracks(
  video,
  audio = [],
  hosts = [HOSTS[0], HOSTS[1], AKAMAI],
  base,
) {
  const requests = [],
    reports = new Map();
  let time = 0,
    gmCalls = 0;
  await benchmark(
    hosts,
    rewritePlayInfo({ dash: { video, audio } }, "", base),
    {
      signal: new AbortController().signal,
      now: () => time,
      async fetch(input) {
        requests.push(input);
        time += 500;
        return {
          status: 206,
          headers: headers(),
          arrayBuffer: () => ({ byteLength: size }),
        };
      },
      gm(d) {
        gmCalls++;
        d.onerror();
      },
    },
    (host, result) => reports.set(host, result),
  );
  return { requests, reports, gmCalls };
}

test("D4 没有共同分片时只测普通视频，不把 Akamai 音频混入排名", async () => {
  const special = {
    baseUrl: "https://edge.mcdn.bilivideo.cn/v1/resource",
    backupUrl: ["https://" + AKAMAI + "/audio.m4s"],
  };
  const mixed = await compareTracks(
    [{ baseUrl: url }],
    [structuredClone(special)],
  );
  assert.equal(mixed.requests.length, 2);
  assert.ok(mixed.requests.every((input) => input.includes("/video.m4s")));
  assert.match(mixed.reports.get(AKAMAI).reason, /本轨无可比样本/);
  const only = await compareTracks([], [structuredClone(special)]);
  assert.deepEqual(only.requests, special.backupUrl);
  assert.match(only.reports.get(HOSTS[0]).reason, /本轨无可比样本/);
});

test("D4/D5 优先共同轨道，独立寻找第二条 Akamai 分片并保留显式端口与转义", async () => {
  const backup = "https://" + AKAMAI + ":443/a%2fb.m4s?x=1&x=2%2f";
  const audio = {
    base_url: url.replace("/video", "/audio"),
    backup_url: [backup.replace(".m4s", ".mp4"), backup],
  };
  const { requests } = await compareTracks([{ baseUrl: url }], [audio]);
  assert.equal(requests.length, 3);
  assert.ok(requests[0].includes("/audio.m4s"));
  assert.equal(requests[2], backup);
});

test("R6 HTTP 只用于播放，测速只用同轨已有 HTTPS，无安全样本不启动 Fetch 或 GM", async () => {
  const plain = url.replace("https:", "http:");
  const backup = plain.replace(HOSTS[0], AKAMAI);
  for (const main of [plain, plain.slice(5)]) {
    const item = { baseUrl: main, backupUrl: [backup] };
    const { requests, reports, gmCalls } = await compareTracks(
      [item],
      [],
      undefined,
      "http://www.bilibili.com/",
    );
    assert.equal(requests.length + gmCalls, 0);
    assert.ok([...reports.values()].every((r) => /HTTP/.test(r.reason)));
    assert.equal(item.baseUrl, main);
  }
  const secure =
    url.replace(HOSTS[0], "cn-edge.bilivideo.cn").replace("/video", "/secure") +
    "&os=bcache";
  const both = await compareTracks([
    {
      baseUrl: plain,
      backupUrl: [secure, backup, backup.replace("http:", "https:")],
    },
  ]);
  assert.equal(both.requests.length, 3);
  assert.ok(both.requests.every((input) => input.startsWith("https:")));
  assert.ok(both.requests[0].includes("/secure.m4s"));
  let calls = 0;
  const result = await probe(plain, {
    fetch: () => {
      calls++;
      return failedFetch();
    },
    gm: (d) => {
      calls++;
      d.onerror();
    },
  });
  assert.equal(calls, 0);
  assert.match(result.reason, /HTTP/);
});

test("D4 首次响应体读完前不启动第二个节点", async () => {
  let release,
    count = 0,
    time = 0;
  const wait = new Promise((resolve) => {
    release = resolve;
  });
  const done = benchmark(
    HOSTS.slice(0, 2),
    tracks,
    {
      signal: new AbortController().signal,
      now: () => time,
      async fetch() {
        count++;
        return {
          status: 206,
          headers: headers(),
          async arrayBuffer() {
            await wait;
            time += 400;
            return { byteLength: size };
          },
        };
      },
    },
    () => {},
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(count, 1);
  release();
  await done;
  assert.equal(count, 2);
});

test("显式传入未命中目标也不发请求或计入排名，动态 os 主机可用同轨四类分片测速", async () => {
  const odd = "odd.bilivideo.com";
  const excluded = "edge.mcdn.bilivideo.cn";
  const dynamic = "edge.bilivideo.cn";
  const video = [
    {
      baseUrl: "https://" + odd + "/other.m4s",
      backupUrl: [
        url,
        "https://" + dynamic + "/os.m4s?os=estgbos",
        "https://" + excluded + "/peer.m4s?os=mcdn",
        "https://strange.example.org/part.m4s?os=aliov",
      ],
    },
  ];
  const { requests, reports, gmCalls } = await compareTracks(
    video,
    [],
    [odd, HOSTS[1], excluded, dynamic, "strange.example.org"],
  );
  assert.deepEqual([...reports.keys()], [HOSTS[1], dynamic]);
  assert.deepEqual(
    requests.map((input) => new URL(input).host),
    [...reports.keys()],
  );
  assert.ok(requests.every((input) => input.includes("/video.m4s")));
  assert.equal(gmCalls, 0);
});

test("未命中的普通分片也不能充当测速模板，有合格音轨时跳过无替代视频", async () => {
  const excluded = [{ baseUrl: "https://odd.bilivideo.com/odd.m4s" }];
  const only = await compareTracks(excluded);
  assert.equal(only.requests.length + only.gmCalls, 0);
  const mixed = await compareTracks(excluded, [
    { base_url: url.replace("/video", "/audio") },
  ]);
  assert.equal(mixed.requests.length, 2);
  assert.ok(mixed.requests.every((input) => input.includes("/audio.m4s")));
});

test("测速同轨按商业与海外同级、BCache、ESTG 选 HTTPS 分片，忽略主机名和特殊路径", async () => {
  const abroad = "https://edge.bilivideo.cn/abroad.m4s?os=akam";
  const local = "https://other.bilivideo.cn/local.m4s?os=coso1bv";
  const cache = "https://cache.bilivideo.cn/cache.m4s?os=bcache";
  const estg = "https://estg.bilivideo.cn/estg.m4s?os=estgother";
  for (const ordered of [[abroad, local], [local, abroad], [cache], [estg]]) {
    const item = {
      baseUrl: "https://upos-sz-mirrorother.bilivideo.com/unknown.m4s",
      backupUrl: [
        "https://upos-tf-all-test.bilivideo.cn/mcdn.m4s?os=mcdn",
        "https://else.example.org/other.m4s?os=ali",
        "https://special.bilivideo.cn/v1/resource/file.m4s?os=cos",
        "http://plain.bilivideo.cn/plain.m4s?os=hwov",
        estg,
        ...(ordered[0] === estg ? [] : [cache]),
        ...ordered,
      ],
    };
    const { requests } = await compareTracks([item], [], [HOSTS[1]]);
    assert.equal(requests.length, 1);
    const sample = new URL(requests[0]);
    assert.equal(sample.host, HOSTS[1]);
    assert.equal(sample.pathname, new URL(ordered[0]).pathname);
    assert.equal(
      sample.searchParams.get("os"),
      new URL(ordered[0]).searchParams.get("os"),
    );
  }
});

test("同轨首址决定同主机后续普通分片的资格，无合格模板时不启动 Fetch 或 GM", async () => {
  const host = "https://cn-sample.bilivideo.cn";
  for (const [first, later, count] of [
    ["mcdn", "ali", 0],
    ["unknown", "hw", 0],
    ["aliov", "mcdn", 1],
  ]) {
    const { requests, gmCalls } = await compareTracks(
      [
        {
          baseUrl: host + "/first.mp4?os=" + first,
          backupUrl: [host + "/later.m4s?os=" + later],
        },
      ],
      [],
      [HOSTS[1]],
    );
    assert.equal(requests.length, count);
    assert.equal(gmCalls, 0);
    if (count) assert.equal(new URL(requests[0]).pathname, "/later.m4s");
  }
});

test("普通测速目标与样本同 Host 时保留显式默认端口，换主机时仅替换主机部分", async () => {
  const host = "sample.bilivideo.cn";
  const sample =
    "https://" + host.toUpperCase() + ":443/s.m4s?os=bdov&x=a%2fb&x=2";
  const { requests } = await compareTracks(
    [{ baseUrl: sample }],
    [],
    [host, HOSTS[1]],
  );
  assert.equal(requests.length, 2);
  assert.ok(requests[0].startsWith(sample + "&_cdn_test="));
  assert.ok(
    requests[1].startsWith(
      sample.replace(host.toUpperCase() + ":443", HOSTS[1]) + "&_cdn_test=",
    ),
  );
});

test("同轨普通分片先后出现都不能抵消特殊路径，显式测速目标也要过滤", async () => {
  const host = "edge.mcdn.bilivideo.cn:8082";
  const normal = "https://" + host + "/bad.m4s?os=cos";
  const special = "https://" + host + "/v1/resource/part.m4s?os=bcache";
  const good = "https://sample.bilivideo.cn/good.m4s?os=estgoss";
  for (const [first, later] of [
    [normal, special],
    [special, normal],
  ]) {
    const { requests, reports, gmCalls } = await compareTracks(
      [{ baseUrl: first, backup_url: [good, later] }],
      [],
      [host, HOSTS[1]],
    );
    assert.deepEqual([...reports.keys()], [HOSTS[1]]);
    assert.equal(requests.length, 1);
    assert.ok(
      requests[0].startsWith(
        good.replace("sample.bilivideo.cn", HOSTS[1]) + "&_cdn_test=",
      ),
    );
    assert.equal(gmCalls, 0);
  }
});

test("跨轨路径证据排除动态和内置分片，优先改用干净的音轨，没有样本时不发请求", async () => {
  for (const host of ["dynamic.bilivideo.cn", HOSTS[0]]) {
    const plain = "https://" + host + "/bad.m4s?os=hwov";
    const evidence = "//" + host.toUpperCase() + ":443/v1/resource?os=estgobs";
    for (const available of [false, true]) {
      const clean = "https://other.bilivideo.cn/audio.m4s?os=bcache";
      const { requests, reports, gmCalls } = await compareTracks(
        [{ baseUrl: plain }],
        [{ base_url: evidence, backup_url: available ? [clean] : [] }],
        [host, HOSTS[1]],
      );
      assert.deepEqual([...reports.keys()], [HOSTS[1]]);
      assert.equal(requests.length, Number(available));
      assert.equal(gmCalls, 0);
      if (available) assert.equal(new URL(requests[0]).pathname, "/audio.m4s");
      else assert.match(reports.get(HOSTS[1]).reason, /无普通分片/);
    }
  }
});

test("Akamai 其他轨道命中特殊路径后，普通备用不再参与共同选轨或测速", async () => {
  const evidence = "https://" + AKAMAI + "/v1/resource?os=akam";
  const backup = "https://" + AKAMAI + "/ordinary.m4s";
  const video = [{ baseUrl: url, backupUrl: [evidence] }];
  const audio = [
    { baseUrl: url.replace("/video", "/audio"), backupUrl: [backup] },
  ];
  const { requests, reports, gmCalls } = await compareTracks(video, audio);
  assert.deepEqual([...reports.keys()], HOSTS.slice(0, 2));
  assert.deepEqual(
    requests.map((input) => new URL(input).pathname),
    ["/video.m4s", "/video.m4s"],
  );
  assert.equal(gmCalls, 0);
});
