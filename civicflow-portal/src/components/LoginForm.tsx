"use client";

import { FormEvent, useState } from "react";
import { getSession, signIn } from "next-auth/react";
import { useRouter, useSearchParams } from "next/navigation";
import Link from "next/link";
import { EMAIL_NOT_VERIFIED } from "@/lib/email-not-verified";
import { PASSWORD_BUSY_MESSAGE } from "@/lib/password-busy";

/** Only the QR attendance check-in link ever needs to survive a login
 * detour — validated strictly (exact pathname, nothing else) so this can't
 * become a general open redirect. */
function safeRedirectTo(raw: string | null): string | null {
  if (!raw) return null;
  return raw === "/attendance/check-in" || raw.startsWith("/attendance/check-in?") ? raw : null;
}

export function LoginForm({ verified }: { verified?: boolean } = {}) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [unconfirmed, setUnconfirmed] = useState<string | null>(null);
  const [resend, setResend] = useState<"idle" | "sending" | "sent" | "failed">("idle");
  const router = useRouter();
  const redirectTo = safeRedirectTo(useSearchParams().get("redirectTo"));
  const destination = redirectTo ?? "/select-organization";

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSubmitting(true);
    setError(null);
    setUnconfirmed(null);
    setResend("idle");

    const emailInput = email.trim().toLowerCase();
    const passwordInput = password;

    if (!emailInput || !passwordInput) {
      setError("Email and password are required");
      setSubmitting(false);
      return;
    }

    try {
      const result = await signIn("saas-credentials", {
        redirect: false,
        email: emailInput,
        password: passwordInput,
        callbackUrl: destination,
      });

      if (result?.error === "TooManyAttempts") {
        setError("Too many sign-in attempts for this account. Please wait 15 minutes and try again, or reset your password.");
        setSubmitting(false);
        return;
      }

      if (result?.error === PASSWORD_BUSY_MESSAGE) {
        setError(PASSWORD_BUSY_MESSAGE);
        setSubmitting(false);
        return;
      }

      if (result?.error === EMAIL_NOT_VERIFIED) {
        setUnconfirmed(emailInput);
        setSubmitting(false);
        return;
      }

      if (!result || result.error) {
        setError("Invalid email or password");
        setSubmitting(false);
        return;
      }

      // With two-step sign-in the password opens nothing yet, except the page
      // that asks for the code.
      const session = await getSession();
      if (session?.mfaPending) {
        router.push(redirectTo ? `/login/mfa?redirectTo=${encodeURIComponent(redirectTo)}` : "/login/mfa");
        return;
      }

      router.push(destination);
      router.refresh();
      return;
    } catch (err) {
      console.error("Login fetch error:", err);
      setError("Unable to sign in. Please try again.");
      setSubmitting(false);
      return;
    }
  };

  const sendNewLink = async () => {
    setResend("sending");
    const response = await fetch("/api/auth/resend-verification", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: unconfirmed }),
    }).catch(() => null);
    setResend(response?.ok ? "sent" : "failed");
  };

  return (
    <div className="w-full max-w-md rounded-xl border border-slate-200 bg-white p-6 shadow-sm">
      <h1 className="text-2xl font-bold text-slate-900">Unestra Cloud</h1>
      <p className="mt-1 text-sm text-slate-600">Sign in with your email and password.</p>

      {verified ? (
        <div className="mt-4 rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-700">
          Email verified! You can now sign in.
        </div>
      ) : null}

      {error ? (
        <div className="mt-4 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
          {error}
        </div>
      ) : null}

      {unconfirmed ? (
        <div role="alert" className="mt-4 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          <p>Your password is right, but {unconfirmed} hasn&apos;t been confirmed yet. Open the link in the email we sent you, then sign in.</p>
          {resend === "sent" ? (
            <p className="mt-2 font-medium">A new link should arrive within a few minutes. Check your spam folder too. If nothing comes, wait 15 minutes and ask again, or contact support.</p>
          ) : (
            <button type="button" disabled={resend === "sending"} onClick={sendNewLink} className="mt-2 font-semibold underline disabled:opacity-60">
              {resend === "sending" ? "Sending…" : "Send a new link"}
            </button>
          )}
          {resend === "failed" ? <p className="mt-2 text-red-700">The email could not be sent. Please try again in a few minutes.</p> : null}
        </div>
      ) : null}

      <form className="mt-6 space-y-4" method="post" onSubmit={handleSubmit}>
        <div>
          <label htmlFor="email" className="mb-1 block text-sm font-medium text-slate-700">Email</label>
          <input
            id="email"
            name="email"
            type="email"
            required
            autoComplete="email"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-emerald-500 focus:outline-none"
            placeholder="you@organization.org"
          />
        </div>

        <div>
          <div className="mb-1 flex items-center justify-between">
            <label htmlFor="password" className="block text-sm font-medium text-slate-700">Password</label>
            <Link href="/forgot-password" className="text-xs text-emerald-600 hover:underline">Forgot password?</Link>
          </div>
          <input
            id="password"
            name="password"
            type="password"
            required
            autoComplete="current-password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-emerald-500 focus:outline-none"
            placeholder="Enter password"
          />
        </div>

        <button
          type="submit"
          disabled={submitting}
          className="w-full rounded-lg bg-emerald-600 px-4 py-2 text-sm font-semibold text-white hover:bg-emerald-700 disabled:opacity-60"
        >
          {submitting ? "Signing in..." : "Sign In"}
        </button>
      </form>

      <p className="mt-5 text-center text-sm text-slate-500">
        Don&apos;t have an account?{" "}
        <Link href="/signup" className="font-medium text-emerald-600 hover:underline">Sign up</Link>
      </p>
    </div>
  );
}
