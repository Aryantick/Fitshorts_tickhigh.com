const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const express = require("express");
const axios = require("axios");

const {
  normalizeIp,
  isPublicCustomerIp,
  resolveClientIp,
  resolveTrustProxySetting,
  invokeWithClientIp,
} = require("../utils/clientIp");
const AsiacellIraqProvider = require("../integrations/telecom/providers/asiacell_iraq.provider");

const CUSTOMER_IP = "45.118.156.80";
const SPOOFED_IP = "9.9.9.9";
const MSISDN = "9647701234567";

function listen(app) {
  const server = http.createServer(app);
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

function getJson(server, headers = {}) {
  const { port } = server.address();
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, path: "/ip", method: "GET", headers },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        });
      }
    );
    req.on("error", reject);
    req.end();
  });
}

function ipApp(trustProxy) {
  const app = express();
  app.set("trust proxy", trustProxy);
  app.get("/ip", (req, res) => {
    res.json({
      resolved: resolveClientIp(req),
      frameworkIp: normalizeIp(req.ip),
    });
  });
  return app;
}

test("trust proxy setting uses a hop count and rejects an open trust-all value", () => {
  assert.equal(resolveTrustProxySetting({}), 1);
  assert.equal(resolveTrustProxySetting({ TRUST_PROXY_HOPS: "2" }), 2);
  assert.equal(resolveTrustProxySetting({ TRUST_PROXY_HOPS: "0" }), false);
  assert.equal(resolveTrustProxySetting({ TRUST_PROXY_HOPS: "true" }), false);
});

test("normalizes IPv4-mapped addresses to the public IPv4 customer address", () => {
  assert.equal(normalizeIp("::ffff:45.118.156.80"), CUSTOMER_IP);
  assert.equal(
    resolveClientIp({
      ip: "::ffff:45.118.156.80",
      headers: { "x-forwarded-for": SPOOFED_IP },
      socket: { remoteAddress: "::ffff:10.0.0.8" },
    }),
    CUSTOMER_IP
  );
});

test("does not forward loopback or private proxy addresses", () => {
  assert.equal(isPublicCustomerIp("127.0.0.1"), false);
  assert.equal(isPublicCustomerIp("10.1.2.3"), false);
  assert.equal(isPublicCustomerIp("192.168.1.20"), false);
  assert.equal(isPublicCustomerIp("172.16.5.4"), false);
  assert.equal(isPublicCustomerIp("::ffff:127.0.0.1"), false);

  assert.equal(
    resolveClientIp({
      ip: "10.0.1.5",
      headers: { "x-forwarded-for": CUSTOMER_IP },
      socket: { remoteAddress: "127.0.0.1" },
    }),
    null
  );
  assert.equal(
    resolveClientIp({
      ip: "::ffff:127.0.0.1",
      headers: { "x-forwarded-for": CUSTOMER_IP },
      socket: { remoteAddress: "::ffff:127.0.0.1" },
    }),
    null
  );
});

test("a spoofed X-Forwarded-For from the client is not the resolved IP behind one trusted proxy", async () => {
  const server = await listen(ipApp(1));
  try {
    const body = await getJson(server, {
      "x-forwarded-for": `${SPOOFED_IP}, ${CUSTOMER_IP}`,
    });
    assert.equal(body.frameworkIp, CUSTOMER_IP);
    assert.equal(body.resolved, CUSTOMER_IP);
    assert.notEqual(body.resolved, SPOOFED_IP);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("a direct client cannot choose the customer IP when no proxy hop is trusted", async () => {
  const server = await listen(ipApp(false));
  try {
    const body = await getJson(server, {
      "x-forwarded-for": CUSTOMER_IP,
    });
    assert.equal(body.resolved, null);
    assert.notEqual(body.frameworkIp, CUSTOMER_IP);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("client IP is passed only to providers that opt in", async () => {
  const optedOut = [];
  await invokeWithClientIp(
    {
      validateOtp(msisdn, otp, requestId) {
        optedOut.push({ msisdn, otp, requestId });
      },
    },
    "validateOtp",
    [MSISDN, "1234"],
    CUSTOMER_IP
  );
  assert.deepEqual(optedOut, [{ msisdn: MSISDN, otp: "1234", requestId: undefined }]);

  const optedIn = [];
  await invokeWithClientIp(
    {
      forwardsClientIp: true,
      validateOtp(msisdn, otp, clientIp) {
        optedIn.push({ msisdn, otp, clientIp });
      },
    },
    "validateOtp",
    [MSISDN, "1234"],
    CUSTOMER_IP
  );
  assert.deepEqual(optedIn, [{ msisdn: MSISDN, otp: "1234", clientIp: CUSTOMER_IP }]);
});

test("Asiacell requests keep the existing bodies and add the customer IP headers", async () => {
  const calls = [];
  const originalCreate = axios.create;
  axios.create = (config) => {
    const instance = originalCreate(config);
    instance.get = async (url, cfg = {}) => {
      calls.push({ method: "GET", url, params: cfg.params, headers: cfg.headers, data: cfg.data, metadata: cfg.metadata });
      return { status: 200, data: { status: "Inactive", msisdn: MSISDN } };
    };
    instance.post = async (url, data, cfg = {}) => {
      calls.push({ method: "POST", url, data, headers: cfg.headers, metadata: cfg.metadata });
      return { status: 200, data: { success: true, transactionId: "TXN1", responseType: 200 } };
    };
    return instance;
  };

  try {
    const provider = new AsiacellIraqProvider({
      base_url: "http://java.example",
      extra_config: { serviceId: "13237" },
    });
    assert.equal(provider.forwardsClientIp, true);

    await provider.checkSub(MSISDN, CUSTOMER_IP);
    await provider.subscribeOtp(MSISDN, "ignored-plan", CUSTOMER_IP, "subscribeOtp", {
      trackerRequestId: "tracker-1",
      antiFrauduniqId: "fraud-1",
    });
    await provider.validateOtp(MSISDN, "1234", CUSTOMER_IP, "validateOtp", "pin-req-1");
    await provider.authOtpGenerate(MSISDN, CUSTOMER_IP);
    await provider.authOtpValidate(MSISDN, "1234", CUSTOMER_IP);
    await provider.subscribeOtp(MSISDN, null, null);

    const [checkSub, sendPin, verifyPin, authSend, authVerify, sendWithoutIp] = calls;

    assert.equal(checkSub.method, "GET");
    assert.equal(checkSub.url, `/beecell-asiacell/api/v1/subscribers/${MSISDN}/info`);
    assert.deepEqual(checkSub.params, { serviceId: "13237" });
    assert.equal(checkSub.data, undefined);
    assert.equal(checkSub.headers["X-Forwarded-For"], CUSTOMER_IP);
    assert.equal(checkSub.headers["X-Real-IP"], CUSTOMER_IP);

    assert.equal(sendPin.url, "/beecell-asiacell/api/v1/otp/send-pin");
    assert.deepEqual(sendPin.data, {
      msisdn: MSISDN,
      trackerRequestId: "tracker-1",
      antiFrauduniqId: "fraud-1",
    });
    assert.equal(sendPin.headers["Content-Type"], "application/json");
    assert.equal(sendPin.headers["X-Forwarded-For"], CUSTOMER_IP);
    assert.equal(sendPin.headers["X-Real-IP"], CUSTOMER_IP);
    assert.equal(sendPin.metadata.action, "subscribeOtp");

    assert.equal(verifyPin.url, "/beecell-asiacell/api/v1/otp/verify-pin");
    assert.deepEqual(verifyPin.data, { msisdn: MSISDN, pin: "1234", pinRequestId: "pin-req-1" });
    assert.equal(verifyPin.headers["Content-Type"], "application/json");
    assert.equal(verifyPin.headers["X-Forwarded-For"], CUSTOMER_IP);
    assert.equal(verifyPin.headers["X-Real-IP"], CUSTOMER_IP);
    assert.equal(verifyPin.metadata.action, "validateOtp");

    assert.equal(authSend.url, "/beecell-asiacell/api/v1/otp/send-pin");
    assert.deepEqual(authSend.data, { msisdn: MSISDN });
    assert.equal(authSend.headers["X-Forwarded-For"], CUSTOMER_IP);
    assert.equal(authSend.headers["X-Real-IP"], CUSTOMER_IP);
    assert.equal(authSend.metadata.action, "authOtpGenerate");

    assert.equal(authVerify.url, "/beecell-asiacell/api/v1/otp/verify-pin");
    assert.deepEqual(authVerify.data, { msisdn: MSISDN, pin: "1234" });
    assert.equal(authVerify.headers["X-Forwarded-For"], CUSTOMER_IP);
    assert.equal(authVerify.headers["X-Real-IP"], CUSTOMER_IP);
    assert.equal(authVerify.metadata.action, "authOtpValidate");

    assert.deepEqual(sendWithoutIp.data, { msisdn: MSISDN });
    assert.equal(sendWithoutIp.headers["Content-Type"], "application/json");
    assert.equal(sendWithoutIp.headers["X-Forwarded-For"], undefined);
    assert.equal(sendWithoutIp.headers["X-Real-IP"], undefined);
  } finally {
    axios.create = originalCreate;
  }
});
