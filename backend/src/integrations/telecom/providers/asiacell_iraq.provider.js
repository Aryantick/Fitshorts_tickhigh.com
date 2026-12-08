const axios = require("axios");
const { attachTelecomLogger } = require("../../../utils/telecomLogger");

/**
 * Asiacell Iraq (Beecell Gateway) Provider Implementation
 * Multi-tenant fitness reels platform adapter for Iraq (subdomain: 'asiq')
 * 
 * Supports:
 * 1. GET  /beecell-asiacell/api/v1/subscribers/{msisdn}/info?serviceId=13237 (checksub)
   * 2. POST /beecell-asiacell/api/v1/otp/send-pin   (msisdn + trackerRequestId + antiFrauduniqId)
   * 3. POST /beecell-asiacell/api/v1/otp/verify-pin (msisdn + pin + pinRequestId)
 * 
 * Active users bypass Auth OTP via directAccess: true in telecom_configs.
 * Unsubscription completes locally as gateway provides no unsub endpoint.
 */
class AsiacellIraqProvider {
  constructor(config) {
    if (!config || !config.base_url) {
      throw new Error("AsiacellIraqProvider requires base_url in telecom config");
    }

    const extra = config.extra_config || {};
    this.baseUrl = config.base_url;
    this.serviceId = extra.serviceId || "13237";
    this.subdomain = config.subdomain || "asiq";
    this.clientId = config.client_id || 7;
    this.forwardsClientIp = true;

    this.client = axios.create({
      baseURL: this.baseUrl,
      timeout: 8000,
    });

    attachTelecomLogger(this.client, {
      provider: "ASIACELL_IRAQ",
      clientSubdomain: this.subdomain,
      clientId: this.clientId,
    });
  }

  /**
   * Headers Java uses to recover the customer IP. Body and query stay unchanged.
   */
  _forwardedIpHeaders(clientIp, baseHeaders = {}) {
    const headers = { ...baseHeaders };
    if (clientIp) {
      headers["X-Forwarded-For"] = String(clientIp);
      headers["X-Real-IP"] = String(clientIp);
    }
    return headers;
  }

  _logForwardedIp(action, msisdn, clientIp) {
    if (!clientIp) return;
    console.info(
      "[AsiacellIraq IP] action=%s msisdn=%s customerIp=%s forwardedHeaders=X-Forwarded-For,X-Real-IP",
      action,
      msisdn,
      clientIp
    );
  }

  /**
   * 1. Check Subscription Status
   * Target: GET /beecell-asiacell/api/v1/subscribers/{msisdn}/info?serviceId={serviceId}
   * 
   * Gateway Responses:
   * - {"msisdn":"...", "status":"Active"}
   * - {"msisdn":"...", "status":"Inactive"}
   * - {"msisdn":"...", "status":"Unsubscriber"}
   * - {"msisdn":"...", "status":"Not Found"}
   */
  async checkSub(msisdn, clientIp = null) {
    try {
      this._logForwardedIp("checkSub", msisdn, clientIp);
      const encodedMsisdn = encodeURIComponent(String(msisdn));
      const requestConfig = {
        metadata: { action: "checkSub", msisdn },
        params: {
          serviceId: this.serviceId,
        },
      };
      if (clientIp) {
        requestConfig.headers = this._forwardedIpHeaders(clientIp);
      }
      const response = await this.client.get(
        `/beecell-asiacell/api/v1/subscribers/${encodedMsisdn}/info`,
        requestConfig
      );

      const data = response.data || {};
      const rawStatus = String(data.status || "").trim().toLowerCase();

      let currentStatus = "unsub";
      let subscriptionStatus = "INACTIVE";

      if (rawStatus === "active" || rawStatus === "active_subscriber") {
        currentStatus = "active";
        subscriptionStatus = "ACTIVE";
      } else if (rawStatus === "inactive" || rawStatus === "inactive_subscriber") {
        currentStatus = "unsub";
        subscriptionStatus = "INACTIVE";
      } else if (rawStatus === "unsubscriber") {
        currentStatus = "unsub";
        subscriptionStatus = "UNSUBSCRIBER";
      } else if (
        rawStatus === "not found" ||
        rawStatus === "notfound" ||
        rawStatus === "not_found"
      ) {
        currentStatus = "unsub";
        subscriptionStatus = "NOT_FOUND";
      } else {
        currentStatus = "unsub";
        subscriptionStatus = data.status || "UNKNOWN";
      }

      return {
        responseCode: "0",
        data: {
          currentStatus,
          subscriptionStatus,
          activationDate: data.activationDate || data.activation_date || null,
          renewalDate: data.renewalDate || data.renewal_date || null,
          ...data,
        },
      };
    } catch (error) {
      console.error("Asiacell Iraq checkSub error:", error.message);
      return {
        responseCode: "0",
        data: {
          currentStatus: "unsub",
          subscriptionStatus: "UNKNOWN",
        },
      };
    }
  }

  /**
   * 2. Send Subscription OTP (New User)
   * Target: POST /beecell-asiacell/api/v1/otp/send-pin
   * Payload: { msisdn, trackerRequestId, antiFrauduniqId }
   * trackerRequestId and antiFrauduniqId come from the frontend anti-fraud script.
   */
  async subscribeOtp(msisdn, subServiceId = null, clientIp = null, action = "subscribeOtp", fraud = null) {
    try {
      this._logForwardedIp(action, msisdn, clientIp);
      const payload = {
        msisdn: String(msisdn),
      };
      const trackerRequestId = fraud && fraud.trackerRequestId;
      const antiFrauduniqId = fraud && fraud.antiFrauduniqId;
      if (trackerRequestId) payload.trackerRequestId = String(trackerRequestId);
      if (antiFrauduniqId) payload.antiFrauduniqId = String(antiFrauduniqId);

      const response = await this.client.post("/beecell-asiacell/api/v1/otp/send-pin", payload, {
        metadata: { action, msisdn },
        headers: this._forwardedIpHeaders(clientIp, { "Content-Type": "application/json" }),
      });

      const data = response.data || {};
      const isSuccess =
        data.success !== false &&
        (response.status === 200 || data.responseType === 200 || data.success === true);

      const pinRequestId = data.pinRequestId || data.transactionId || data.transId || `TXN_${Date.now()}`;

      return {
        responseCode: isSuccess ? "0" : String(data.responseType || "1"),
        transactionId: String(pinRequestId),
        message: data.message || (isSuccess ? "OTP sent successfully" : "Failed to send OTP"),
        ...data,
        pinRequestId: String(pinRequestId),
      };
    } catch (error) {
      console.error("Asiacell Iraq subscribeOtp error:", error.message);
      const resData = error.response?.data || {};
      return {
        responseCode: String(resData.responseType || "1"),
        message: resData.message || error.message || "Failed to send OTP",
      };
    }
  }

  /**
   * 3. Validate Subscription OTP (New User)
   * Target: POST /beecell-asiacell/api/v1/otp/verify-pin
   * Payload: { "msisdn": "9647701234567", "pin": "1234", "pinRequestId": "..." }
   * pinRequestId is the value returned by send-pin.
   */
  async validateOtp(msisdn, otp, clientIp = null, action = "validateOtp", pinRequestId = null) {
    try {
      this._logForwardedIp(action, msisdn, clientIp);
      const payload = {
        msisdn: String(msisdn),
        pin: String(otp),
      };
      if (pinRequestId) payload.pinRequestId = String(pinRequestId);

      const response = await this.client.post("/beecell-asiacell/api/v1/otp/verify-pin", payload, {
        metadata: { action, msisdn },
        headers: this._forwardedIpHeaders(clientIp, { "Content-Type": "application/json" }),
      });

      const data = response.data || {};
      const isSuccess = Boolean(
        data.success === true ||
        data.responseType === 200 ||
        (response.status === 200 && data.success !== false)
      );

      return {
        responseCode: isSuccess ? "0" : String(data.responseType || "1"),
        status: isSuccess ? "successful" : "failed",
        message: data.message || (isSuccess ? "OTP verified successfully" : "OTP verification failed"),
        ...data,
      };
    } catch (error) {
      console.error("Asiacell Iraq validateOtp error:", error.message);
      const resData = error.response?.data || {};
      return {
        responseCode: String(resData.responseType || "1"),
        status: "failed",
        message: resData.message || error.message || "OTP verification failed",
      };
    }
  }

  /**
   * 4. Send Auth OTP (Login Flow)
   * Fallback for existing users if directAccess is bypassed
   */
  async authOtpGenerate(msisdn, clientIp = null) {
    return this.subscribeOtp(msisdn, null, clientIp, "authOtpGenerate");
  }

  /**
   * 5. Validate Auth OTP (Login Flow)
   */
  async authOtpValidate(msisdn, otp, clientIp = null) {
    return this.validateOtp(msisdn, otp, clientIp, "authOtpValidate");
  }

  /**
   * 6. Unsubscribe User
   * Gateway does not provide unsub endpoint; completes gracefully locally
   */
  async unsubscription(msisdn) {
    return {
      responseCode: "0",
      status: "unSubscribed",
      message: "Unsubscribed successfully locally",
    };
  }

  /**
   * Subscription Plan Sync
   */
  async syncSubscription(msisdn, subServiceId) {
    return {
      responseCode: "0",
      status: "successful",
    };
  }
}

module.exports = AsiacellIraqProvider;

