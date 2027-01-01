import { Link } from 'react-router-dom';

export default function TermsPage() {
  return (
    <div className="min-h-screen bg-background text-foreground">
      <div className="mx-auto max-w-3xl px-6 py-12">
        <Link to="/" className="text-sm text-primary underline">
          ← Back to WewoPay
        </Link>
        <h1 className="text-3xl font-bold tracking-tight mt-6">User Agreement</h1>
        <p className="text-sm text-muted-foreground mt-2">Last updated: October 25, 2026</p>

        <div className="mt-8 space-y-6 text-sm leading-relaxed text-muted-foreground">
          <section>
            <h2 className="text-base font-semibold text-foreground">1. What WewoPay does</h2>
            <p className="mt-2">
              WewoPay is a billing platform for freelance developers and studios. It lets you create
              billing projects, share payment links with clients, collect payments, and receive
              payouts to your verified bank account. Client payments are processed through our
              verified Paystack account — you do not need your own Paystack account.
            </p>
          </section>

          <section>
            <h2 className="text-base font-semibold text-foreground">2. Your account</h2>
            <p className="mt-2">
              You are responsible for keeping your login details safe and for the accuracy of your
              studio, bank, and project information. Payouts go only to the bank account you verify
              in your dashboard, so keep those details current.
            </p>
          </section>

          <section>
            <h2 className="text-base font-semibold text-foreground">3. Fees</h2>
            <p className="mt-2">
              WewoPay charges a platform commission on each successful client payment, based on your
              plan: Free 3.0%, Pro 1.5%, Business 0.8% per transaction. Paystack's actual processing
              fee also applies. Paystack's published Ghana rate is 1.95% (estimate;
              the actual fee per transaction governs). For milestone holds (in testing), both
              are deducted when the milestone is released. Paid plans run for the period shown in your settings; after expiry your
              account bills at the Free 3.0% rate until renewed.
            </p>
          </section>

          <section>
            <h2 className="text-base font-semibold text-foreground">4. Milestone hold (in testing), disputes and refunds</h2>
            <p className="mt-2">
              On milestone-hold projects (in testing), the client funds each milestone up front. Funded milestone money
              is held in WewoPay's Paystack balance — WewoPay is not a bank or a licensed escrow
              agent — until the client approves delivery, at which point the amount, minus the
              actual Paystack fee and your platform commission, is credited to your available
              balance for withdrawal to your verified bank account.
            </p>
            <p className="mt-2">
              If the client disputes a funded or delivered milestone, the funds stay held while
              WewoPay reviews the dispute. WewoPay may release the funds to the developer or refund
              the client, based on the evidence both sides provide. Refunds are returned to the
              client's original payment method via Paystack; Paystack's processing fee may not be
              refundable. Other payments are credited to your available balance once confirmed.
              You remain responsible for delivering the work your clients paid for.
            </p>
          </section>

          <section>
            <h2 className="text-base font-semibold text-foreground">5. Fair use</h2>
            <p className="mt-2">
              You may not use WewoPay for fraud, money laundering, or any illegal activity. We may
              suspend or close accounts that break this agreement or put client funds at risk.
            </p>
          </section>

          <section>
            <h2 className="text-base font-semibold text-foreground">6. Changes</h2>
            <p className="mt-2">
              We may update this agreement from time to time. Continued use of WewoPay after a change
              means you accept the updated terms.
            </p>
          </section>
        </div>
      </div>
    </div>
  );
}
