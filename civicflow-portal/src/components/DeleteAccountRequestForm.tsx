"use client";

import { FormEvent, useState } from "react";
import Link from "next/link";

type Stage = "form" | "sent";

/**
 * Public, no-login-required "request account deletion" page. Mirrors
 * ForgotPasswordForm's shape exactly (same always-succeed response from the
 * API so this page can never be used to probe which emails are registered).
 * This is the entry point for mobile (opened via the system browser, which
 * doesn't share the app's session) and for anyone who no longer has app
 * access at all.
 */
export function DeleteAccountRequestForm() {
  const [stage, setStage] = useState<Stage>("form");
  const [email, setEmail] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSubmitting(true);
    setError(null);

    try {
      const res = await fetch("/api/account/delete-request", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: email.trim().toLowerCase() }),
      });
      if (!res.ok) {
        const data = await res.json();
        setError(data.error || "Something went wrong. Please try again.");
        setSubmitting(false);
        return;
      }
      setStage("sent");
    } catch {
      setError("Unable to connect. Please try again.");
      setSubmitting(false);
    }
  };

  if (stage === "sent") {
    return (
      <div className="w-full max-w-md rounded-xl border border-slate-200 bg-white p-6 shadow-sm text-center">
        <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-full bg-emerald-100 text-emerald-600 text-2xl">✉</div>
        <h1 className="text-xl font-bold text-slate-900">Check your email</h1>
        <p className="mt-2 text-sm text-slate-600">
          If <span className="font-medium text-slate-800">{email}</span> is registered, we sent a confirmation
          link. It expires in 30 minutes.
        </p>
        <p className="mt-4 text-xs text-slate-400">Check your spam folder if you don&apos;t see it.</p>
        <Link href="/login" className="mt-6 inline-block text-sm font-medium text-emerald-600 hover:underline">
          Back to sign in
        </Link>
      </div>
    );
  }

  return (
    <div className="w-full max-w-md rounded-xl border border-slate-200 bg-white p-6 shadow-sm">
      <h1 className="text-2xl font-bold text-slate-900">Delete your account</h1>
      <p className="mt-1 text-sm text-slate-600">
        Enter your account email and we&apos;ll send you a link to confirm permanent deletion.
      </p>
      <div className="mt-4 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
        <p>
          This deletes your personal Unestra account, used for both the Unestra mobile app and the web portal: your
          login, name, email address, phone number, password, sign-in sessions and notification registrations.
        </p>
        <p className="mt-2">
          Any recurring gifts you set up are cancelled, so no further payments are taken. Payments already made are not
          refunded.
        </p>
        <p className="mt-2">
          It does not delete any organization you belong to. Records an organization keeps about you — such as its
          member roster entry, past payments and contributions, messages and meeting records — stay with that
          organization; contact the organization to ask about those.
        </p>
        <p className="mt-2">
          If you are the only owner of an organization, you will be asked to transfer ownership first. Need help?
          Contact support@getunestra.com.
        </p>
      </div>

      {error ? (
        <div className="mt-4 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">{error}</div>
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
            onChange={(e) => setEmail(e.target.value)}
            className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-emerald-500 focus:outline-none"
            placeholder="you@organization.org"
          />
        </div>

        <button
          type="submit"
          disabled={submitting}
          className="w-full rounded-lg bg-red-600 px-4 py-2 text-sm font-semibold text-white hover:bg-red-700 disabled:opacity-60"
        >
          {submitting ? "Sending..." : "Send confirmation link"}
        </button>
      </form>

      <p className="mt-5 text-center text-sm text-slate-500">
        <Link href="/login" className="font-medium text-emerald-600 hover:underline">Back to sign in</Link>
      </p>
    </div>
  );
}
