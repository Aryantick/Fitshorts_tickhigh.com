const otpService = require("./otp.service");
const apiResponse = require("../../utils/apiResponse");
const { resolveClientIp } = require("../../utils/clientIp");

/**
 * Controller: Send Subscription OTP (POST /api/otp/send)
 * Triggers subscription OTP send request to the resolved tenant telecom gateway
 */
async function sendOtp(req, res) {
  const { msisdn, subServiceId, purchaseTypeId, trackerRequestId, antiFrauduniqId } = req.body || {};
  if (!msisdn) {
    return apiResponse(res, 400, "msisdn is required");
  }

  try {
    const clientId = req.client ? req.client.id : 1;
    const clientIp = resolveClientIp(req);
    const effectiveSubServiceId = subServiceId || purchaseTypeId || (clientId === 4 ? 2 : 1);
    const result = await otpService.sendSubscribeOtp(msisdn, effectiveSubServiceId, clientId, clientIp, {
      trackerRequestId,
      antiFrauduniqId,
    });
    return apiResponse(res, 200, "OTP sent successfully", result);
  } catch (error) {
    return apiResponse(res, 400, error.message);
  }
}

/**
 * Controller: Verify Subscription OTP (POST /api/otp/verify)
 * Verifies OTP with telecom gateway, creates user, records client relation & subscription state, sets refresh cookie & returns JWT access token
 */
async function OtpVerify(req, res) {
  const { msisdn, otp, pinRequestId, transactionId } = req.body || {};
  if (!msisdn || !otp) {
    return apiResponse(res, 400, "Msisdn & OTP are required");
  }

  try {
    const clientId = req.client ? req.client.id : 1;
    const clientIp = resolveClientIp(req);
    const result = await otpService.verifySubscribeOtp(
      msisdn,
      otp,
      clientId,
      clientIp,
      pinRequestId || transactionId
    );

    res.cookie("refreshToken", result.refreshToken, {
      httpOnly: true,
      secure: false,
      sameSite: "lax",
      maxAge: 30 * 24 * 60 * 60 * 1000,
    });

    return apiResponse(res, 200, "OTP verified successfully", {
      accessToken: result.accessToken,
      user: result.user,
    });
  } catch (error) {
    return apiResponse(res, 400, error.message);
  }
}

module.exports = { sendOtp, OtpVerify };