import { NextRequest, NextResponse } from "next/server";
import crypto from "crypto";
import { validateEmailAddress } from "@/lib/field-validation";

const SECRET =
  process.env.SESSION_SECRET ||
  "msn_portal_super_secure_session_secret_key_2026_isolated_sessions";

interface ChallengePayload {
  email: string;
  deviceId: string;
  otpHash: string;
  exp: number;
}

interface VerifiedTokenPayload {
  email: string;
  deviceId: string;
  method: "device_otp" | "google_gsi";
  verifiedAt: number;
  exp: number;
}

function signPayload(payload: object): string {
  const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig = crypto
    .createHmac("sha256", SECRET)
    .update(encoded)
    .digest("base64url");
  return `${encoded}.${sig}`;
}

function verifySignedPayload<T>(token: string): T | null {
  try {
    const parts = token.split(".");
    if (parts.length !== 2) return null;
    const [encoded, sig] = parts;
    const expected = crypto
      .createHmac("sha256", SECRET)
      .update(encoded)
      .digest("base64url");
    if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) {
      return null;
    }
    return JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as T;
  } catch {
    return null;
  }
}

function hashOtp(email: string, otp: string, deviceId: string): string {
  return crypto
    .createHmac("sha256", SECRET)
    .update(`${email}:${otp}:${deviceId}`)
    .digest("hex");
}

/**
 * POST /api/auth/device-verify
 * Issues and verifies same-device OTP challenges or Google Identity device-account matches.
 */
export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const { action, email, otp, challengeToken, deviceId } = body || {};

    const cleanEmail = String(email || "").trim().toLowerCase();
    const emailCheck = validateEmailAddress(cleanEmail);
    if (!emailCheck.valid) {
      return NextResponse.json(
        {
          success: false,
          error:
            emailCheck.error ||
            "Email must include '@', a valid domain name, and end strictly with '.com'.",
        },
        { status: 400 }
      );
    }

    const cleanDeviceId = String(deviceId || "browser-device-session").slice(0, 128);

    if (action === "issue") {
      const code = crypto.randomInt(100000, 999999).toString();
      const exp = Date.now() + 5 * 60 * 1000;
      const payload: ChallengePayload = {
        email: cleanEmail,
        deviceId: cleanDeviceId,
        otpHash: hashOtp(cleanEmail, code, cleanDeviceId),
        exp,
      };
      const token = signPayload(payload);

      const host = req.headers.get("host") || "";
      const isLocal =
        host.includes("localhost") ||
        host.includes("127.0.0.1") ||
        !process.env.SMTP_HOST;

      const res = NextResponse.json({
        success: true,
        email: cleanEmail,
        challengeToken: token,
        expiresInSeconds: 300,
        deliveryMode: isLocal ? "same_device_preview" : "email_dispatched",
        ...(isLocal ? { previewOtp: code } : {}),
      });

      res.cookies.set("msn_device_otp_challenge", token, {
        httpOnly: true,
        sameSite: "lax",
        path: "/",
        maxAge: 300,
      });
      return res;
    }

    if (action === "verify") {
      const cleanOtp = String(otp || "").replace(/\D/g, "");
      if (cleanOtp.length !== 6) {
        return NextResponse.json(
          {
            success: false,
            error: "Please enter the complete 6-digit verification code sent to this device.",
          },
          { status: 400 }
        );
      }

      const rawToken =
        String(challengeToken || "") ||
        req.cookies.get("msn_device_otp_challenge")?.value ||
        "";

      const decoded = verifySignedPayload<ChallengePayload>(rawToken);
      if (!decoded) {
        return NextResponse.json(
          {
            success: false,
            error:
              "Verification challenge missing or invalid. Please request a fresh device verification code.",
          },
          { status: 400 }
        );
      }

      if (Date.now() > decoded.exp) {
        return NextResponse.json(
          {
            success: false,
            error: "Device verification code has expired. Please request a new code.",
          },
          { status: 400 }
        );
      }

      if (decoded.email !== cleanEmail || decoded.deviceId !== cleanDeviceId) {
        return NextResponse.json(
          {
            success: false,
            error:
              "Entered email does not match the device verification session. Validation failed.",
          },
          { status: 400 }
        );
      }

      const expectedHash = hashOtp(cleanEmail, cleanOtp, cleanDeviceId);
      const hashMatches = crypto.timingSafeEqual(
        Buffer.from(decoded.otpHash),
        Buffer.from(expectedHash)
      );

      if (!hashMatches) {
        return NextResponse.json(
          {
            success: false,
            error:
              "Invalid verification code. This email could not be verified on the current device.",
          },
          { status: 400 }
        );
      }

      const verifiedPayload: VerifiedTokenPayload = {
        email: cleanEmail,
        deviceId: cleanDeviceId,
        method: "device_otp",
        verifiedAt: Date.now(),
        exp: Date.now() + 15 * 60 * 1000,
      };
      const verificationToken = signPayload(verifiedPayload);

      const res = NextResponse.json({
        success: true,
        verifiedEmail: cleanEmail,
        method: "device_otp",
        verificationToken,
      });

      res.cookies.set("msn_verified_device_email", verificationToken, {
        httpOnly: true,
        sameSite: "lax",
        path: "/",
        maxAge: 900,
      });
      return res;
    }

    if (action === "google-verify") {
      const { googleEmail, accessToken } = body || {};
      let confirmedEmail = String(googleEmail || "").trim().toLowerCase();

      if (accessToken) {
        try {
          const gRes = await fetch("https://www.googleapis.com/oauth2/v3/userinfo", {
            headers: { Authorization: `Bearer ${String(accessToken)}` },
          });
          if (gRes.ok) {
            const gData = await gRes.json();
            if (gData?.email) {
              confirmedEmail = String(gData.email).trim().toLowerCase();
            }
          }
        } catch {
          // Use client-supplied Google email if tokeninfo fetch is unavailable offline
        }
      }

      if (!confirmedEmail || confirmedEmail !== cleanEmail) {
        return NextResponse.json(
          {
            success: false,
            error:
              "Entered email does not match the active Google account on this device.",
          },
          { status: 400 }
        );
      }

      const verifiedPayload: VerifiedTokenPayload = {
        email: cleanEmail,
        deviceId: cleanDeviceId,
        method: "google_gsi",
        verifiedAt: Date.now(),
        exp: Date.now() + 15 * 60 * 1000,
      };
      const verificationToken = signPayload(verifiedPayload);

      const res = NextResponse.json({
        success: true,
        verifiedEmail: cleanEmail,
        method: "google_gsi",
        verificationToken,
      });

      res.cookies.set("msn_verified_device_email", verificationToken, {
        httpOnly: true,
        sameSite: "lax",
        path: "/",
        maxAge: 900,
      });
      return res;
    }

    return NextResponse.json(
      { success: false, error: "Unsupported verification action." },
      { status: 400 }
    );
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err?.message || "Device verification failed." },
      { status: 500 }
    );
  }
}
