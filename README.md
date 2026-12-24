# @mesub/react

The browser side of [Mesub](https://mesub.io), recurring payments on Solana: a
Subscribe button and a list of subscriptions that handle the wallet for you.

It is a complement to [`@mesub/node`](https://github.com/Mesub-io/node-sdk),
which does everything on its own. This package only spares you the wallet
part in the browser: picking one, connecting it, signing in the right order.

- It **never talks to Mesub** and holds **no key**. It calls your own server,
  on the routes `@mesub/node` mounts there.
- Your customer has **no Mesub account**. Who they are comes from your own
  login: there is no sign-in here, no session, no token.
- It is **not a wallet connector** for your site. It asks a wallet for an
  account when it needs a signature, and never disconnects one.

**[Read the docs](https://docs.mesub.io/docs/react)** for the walkthrough.

[![npm](https://img.shields.io/npm/v/@mesub/react)](https://www.npmjs.com/package/@mesub/react)

> **Status: early, 0.x.** The API may still change between minor versions:
> `npm update` takes patches (0.1.x), a new minor (0.2.0) takes
> `npm install @mesub/react@latest`. See the
> [board](https://github.com/orgs/Mesub-io/projects/5) for what is next.

## Install

```sh
npm install @mesub/react
```

`react` and `react-dom` 18 or later are peer dependencies. Every release is
built by GitHub Actions from a tagged commit and published with a provenance
statement: `npm audit signatures` verifies it.

## Requirements

React 18 or 19. Works with Next.js's App Router: the build starts with
`'use client'`. Nothing Solana to install on your side.

On your server, `@mesub/node` with its routes mounted (`mesubRoutes` or
`mesubRouteHandlers`): `@mesub/react` 0.2.x works with the routes of
`@mesub/node` 0.2.0 and later. Free trials, which Mesub does not offer yet, will
need both `@mesub/react` 0.2.0 and `@mesub/node` 0.3.0.

## One line on each side

On your server, after your own login
([details](https://github.com/Mesub-io/node-sdk#routes-for-the-react-widget)):

```ts
import { mesubRoutes } from '@mesub/node/express';

app.use(
    '/api/mesub',
    mesubRoutes({ customer: (req) => (req.user ? { external_id: req.user.id } : null) }),
);
```

Always give `external_id` to a customer who has an account with you, from a session
you verified, always the same one: not their email, and never a fixed value. It is
how Mesub knows them on another wallet: a plan then gives them one free trial, one
you stopped stays out, and they cannot pay twice while a payment waits for its
confirmation.

In your app, once:

```tsx
import { MesubProvider } from '@mesub/react';
import '@mesub/react/styles.css';

export function App({ children }) {
    return <MesubProvider endpoint="/api/mesub">{children}</MesubProvider>;
}
```

Import the stylesheet after your own CSS reset. With Tailwind before 3.4.2, whose
reset takes the background off every button, one loaded after it leaves the
widget's buttons blank.

| Prop              | What it is                                                                                                                                                  |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `endpoint`        | Where you mounted the routes. A path on your site, or a full URL.                                                                                           |
| `chain`           | The network the wallet signs for: `solana:mainnet` (the default, where Mesub runs). It must match your plans' `network`.                                    |
| `fetch`           | Your own `(url, init) => Promise<Response>`, to add headers or credentials.                                                                                 |
| `theme`           | `light`, `dark` or `auto`, set on the widget as `data-mesub-theme`.                                                                                         |
| `manageUrl`       | Where "Cancel any time" leads once subscribed: your own page (`/account`, or a full URL). Mesub's page by default; `null` for no button.                    |
| `openInWalletUrl` | On a phone with no wallet in the browser, the page Phantom or Solflare reopens in its own browser (`/pricing`, or a full URL). The current page by default. |

Requests go with `credentials: 'include'`, so your session cookie travels. If
your login is a bearer token instead, add it in `fetch`:

```tsx
const authed = useCallback(
    (url: string, init: RequestInit) =>
        fetch(url, { ...init, headers: { ...init.headers, Authorization: `Bearer ${token}` } }),
    [token],
);

<MesubProvider endpoint="/api/mesub" fetch={authed}>
```

Keep it in `useCallback`, on what it reads: a new function is a new customer to
the widget, which drops every answer still on its way and reads everything
again. Written in place, it does so at every render. On a page that renders
faster than your server answers (a countdown), a list then stays on "Loading".

With a cookie, nothing tells the widget that somebody else signed in. If your
page stays mounted then (an account switcher, a team picker), key the provider
by the customer: `<MesubProvider key={customerId} endpoint="/api/mesub">`. Do so
with a token too. A new `fetch` alone reads the new customer's lists and drops
the late answers of the one before, but a list stays until the next one is read,
and a button that says "Subscribed", or an open window, stays as it was.

## Subscribe

```tsx
import { SubscribeButton } from '@mesub/react';

<SubscribeButton plan="pro" onSubscribed={(subscription) => unlock(subscription)}>
    Subscribe to Pro
</SubscribeButton>;
```

`plan` is the plan's slug, as set in the Mesub dashboard. The click opens one
dialog, from the plan to the receipt:

1. **The plan**: its name, price and period, from `GET /plans/:slug`, and its end
   when it has one. A plan ends on any second, so its end is always written
   with its time, in UTC, the same for every subscriber: `Oct 20, 2026, 23:59 UTC`.
   A plan that ends before a second charge can run is priced `once`, with the
   end its access runs to.
2. **A wallet**: the installed wallets that can sign
   ([Wallet Standard](https://github.com/wallet-standard/wallet-standard), so
   Phantom, Solflare and the others). The one picked is asked for its account.
3. **The review**: your server prepares the subscription
   (`POST /subscriptions`), and the dialog shows the price, the next charge as
   the terms date it, the paying wallet and the terms, before the wallet is asked
   anything. The SOL it costs, a deposit returned when the subscription is closed
   and the network fee, is on the wallet's own screen. When Mesub pays the
   network fee, the review shows what the wallet pays back as the `Network fee`
   row, in the plan's token (`costs.token_fee`). When the terms say that the
   transaction ends other subscriptions of the wallet, that line is shown above
   the button too, not only among the terms.
   From here to the receipt, the terms decide whether it is a single charge
   (`Amount: 2 USDC, a single charge`): no next charge is shown then, only the
   end of the access.
4. **Two approvals**: the wallet signs the terms, a message
   (`solana:signMessage`), then the transaction, without sending it
   (`solana:signTransaction`). A transaction lives about half a minute, so a
   fresh one is asked for once the terms are signed
   (`POST /subscriptions/:id/transaction`), and that one is signed. If it names
   new terms, they are shown and signed again. A server whose `@mesub/node`
   predates the route answers 404: the transaction of the review is signed.
5. **Confirming**: both go to `POST /subscriptions/:id/submit`. Mesub co-signs
   and sends the transaction, and `onSubscribed` fires once it landed. With the
   window closed before that, your server is asked first whose the subscription is
   (`GET /subscriptions/:id`): without that word, or with the page left,
   `onSubscribed` waits until Subscribe is opened again. Give access from your
   server (`mesub.access`, webhooks), never from this callback alone.
   A transaction that expired before it was sent (`transaction_expired`, as an
   error code or as the submit's `reason_code`) is replaced once, for the same
   subscription, and signed again; a second expiry in a row stops there. "Nothing
   was charged." is said of the error code only: with the `reason_code` it was sent,
   and a node behind says as much of one that landed. One the wallet held past its `transaction_expires_at` is
   replaced the same way before it is submitted, the time left counted on your
   server's clock (its `Date` header) when the browser can read it.

The button is a `<button>` with `data-mesub-subscribe` and `data-mesub-state`
(`idle`, `open`, `signing`, `confirming` or `subscribed`). `children` is its
label, every other button prop goes to the button, and an `onClick` that calls
`preventDefault()` stops the flow. Once subscribed it is followed by
`<span data-mesub-receipt>`.

For a button of your own, `useSubscribe` opens the same dialog:

```tsx
import { useSubscribe } from '@mesub/react';

function Buy() {
    const { state, subscribe } = useSubscribe('pro', { onSubscribed: unlock });
    return (
        <button disabled={state !== 'idle'} onClick={() => void subscribe()}>
            {state === 'subscribed' ? 'Thanks!' : 'Buy'}
        </button>
    );
}
```

`subscribe()` resolves when the dialog closes: with the subscription, or null
when it did not go through. The hook also gives `subscription` and
`signature`, the transaction's id when the wallet is its first signer.

A subscription made is not always a payment. Nothing was paid when its `status` is
`trialing`, nor when it has a `no_charge_until`: a customer you let back over what they
still held, whom Mesub charges nothing before that date. That field is only on what
`onSubscribed`, `subscribe()` and the hook give, never on a subscription read later.

## Manage

```tsx
import { ManageButton } from '@mesub/react';

<ManageButton plan="pro" />;
```

A button, like `SubscribeButton`: it opens the customer's subscription to that
plan in the Mesub window. One subscription, not a list: how it stands, what is
charged next, the latest payments with their receipts, and the one thing it
allows now (cancel, resume or close). With several, it is one that will still be
charged, before one cancelled or stopped, before one that ended. Leave `plan` out
to open the customer's subscription whatever its plan. Pass children to word the button your way.

The payments and the next charge come from `GET /subscriptions/:id` of the
routes; on a server that predates it, the window stands without them.

To list every subscription in a page of yours instead:

```tsx
import { ManageSubscriptions } from '@mesub/react';

<ManageSubscriptions onChanged={(subscription) => refresh(subscription)} />;
```

The signed-in customer's subscriptions, from `GET /subscriptions`: each with
its plan, its status, its next charge or the end of its access, the wallet that
pays it, and the one thing it allows now. A subscription in the last period of
a plan that ends has no next charge: it shows the end of its access instead.

| The subscription is                                                    | It allows  |
| ---------------------------------------------------------------------- | ---------- |
| running (`active`, `unpaid`, `stopped`)                                | **Cancel** |
| `cancelled`, with access still running                                 | **Resume** |
| `closable: true` (ended, cancelled and past its end, stopped for good) | **Close**  |

Close follows `closable`, as Mesub last read the chain. Until then, a card
shows **Close from** and the date of `closable_from`, and offers Close once
that date passes with the page open. A cancellation with a payment missed has
no access and cannot be resumed: it offers nothing until it can be closed. A
server that predates `closable` is read by the status and the dates, as before.
A `stopped` one says why from `stop_reason`: every retry failed, the date to pay
by passed, or the wallet's approval was closed for good (that one is closed, not
cancelled).

Each opens a dialog that says what it does, then runs two steps: your server
builds a transaction (`POST /subscriptions/:id/cancel`, `/resume` or `/close`),
the wallet **signs and sends it itself** (`solana:signAndSendTransaction`), and
its signature goes to the matching `/confirm`. The list is read again after.
When Mesub pays the network fee, the build answers `signs_first`: the wallet
then only signs it (`solana:signTransaction`), and the signed transaction goes
to the matching `/submit`, which sends it. A wallet with no SOL can do it; a
resume then costs the network fee in the plan's token. So a wallet that can do
either is offered, and one that cannot do what the build asks is told to use
another.

A late one (`unpaid`) also shows **Pay now** when paying can succeed: the
customer pays the missed period at once, with nothing to sign, through
`POST /subscriptions/:id/retry` of the routes (`subscriptions.retry` of
`@mesub/node`). Not on a paused one, on a wallet that no longer approves it,
nor past its date to pay by. What came of it is said under the button: the
payment on its way, or why not (a short wallet spends no retry). The list is
then read again for a minute, until it shows the payment. On Free,
where Mesub does not try again on its own, the card shows that date to pay by.

When the server could not read a subscription's past payments, its window
says so in one line rather than show none.

One whose charges are held back for a cause that is not the customer's
(`blocked_since`) says so in one line: payments are on hold, nothing is asked
of them, and until when their access runs. The cause is never named to them,
and **Pay now** is not offered meanwhile.

Only the wallet that pays a subscription can sign for it. One already
connected to your site is found without a prompt; otherwise the customer picks
it. Closing returns the deposit to whoever paid it: that wallet, or Mesub
when it paid it.

For a list of your own, `useSubscriptions` gives the same:

```tsx
import { useSubscriptions } from '@mesub/react';

function Mine() {
    const { state, subscriptions, error, reload, manage } = useSubscriptions();

    if (state === 'signed-out') return <a href="/login">Sign in</a>;
    return subscriptions.map((held) => (
        <button key={held.id} disabled={!held.action} onClick={() => void manage(held.id)}>
            {held.plan}: {held.status}, {held.action ?? 'nothing to do'}
        </button>
    ));
}
```

- `state` is `loading`, `ready`, `signed-out` or `error` (with `error`, the
  server's message).
- `subscriptions` are newest first, each with `action`: `cancel`, `resume`,
  `close` or null, and `payable`: whether **Pay now** can succeed. Checkouts
  nobody signed are left out.
- `hasMore` is true when the customer holds more than the server listed (its
  500 newest): older ones are missing. `ManageSubscriptions` says so under its
  list.
- `payNow(id)` pays that late payment now and resolves `{ ok, message }`, the
  words to show; it never throws.
- `manage(id)` opens the dialog for that action and resolves when it closes:
  the subscription as it is now, or null if nothing changed.
- Every list reads again when a subscription is made or changed through the
  widget; `reload()` does it on demand.

Fields are as `@mesub/node` serves them: snake case, dates as ISO strings.

## Buy once

```tsx
import { BuyButton } from '@mesub/react';

<BuyButton offer="<offer id>" />;
```

From 0.1.6. Sells an offer once: a lifetime access or a pass. The button reads the offer
from your server (`GET /offers/:id`) and words itself, "Buy for 199 USDC".
A token off the vouched list has no symbol: it is named by its short mint,
"Buy for 1,000 DezX…B263", as the checkout names it; the purchases list does
the same.
A click asks your server for a checkout link for the signed-in customer
(`POST /offers/:id/checkout`) and opens Mesub's checkout page in a new tab,
your page staying open behind it. When the browser blocks the tab (a popup
blocker, an in-app wallet browser), this tab goes to the checkout instead.
`target="same-tab"` always leaves your page. Keep `MesubProvider` mounted until the
link comes: inside a menu that closes on the click, nothing opens. Pass `onCheckout={(url) => ...}`
to open it your way: no tab is opened then. An offer that cannot be
bought now, stopped or past the paid purchases your tier allows, shows "Not
available", disabled. A refused click says why under the button, in words for
the buyer: already bought for life, no longer sold, or not for sale right now.
`useBuy(offerId, { target, onCheckout })` gives the same states for a button
of your own; call its `buy()` straight from the click, or the browser blocks
the tab.

To show what the customer bought, turn on `purchases` in the provider:

```tsx
<MesubProvider endpoint="/api/mesub" purchases>
```

`ManageButton` and `ManageSubscriptions` then list the customer's purchases
beside their subscriptions: "Lifetime", or a pass with its end and the days
left ("Until Jan 23, 2027, 18 days left"). Passes bought one after another
show the end of the last. `MesubPurchases` lists them alone, `usePurchases()`
gives the rows. They read `GET /purchases`; on a server that predates it the
list says nothing and the rest stands.

These routes are mounted by `@mesub/node` 0.2.0. A customer is named by your
own id or their email, never by a wallet.

## The states to know

Each one has its own screen, and says whether anything moved: "Nothing was
charged." (or "Nothing changed.") only when nothing can have landed.

In the same tab, a payment sent with no answer is checked before another one can
be made for that plan. It stays "Payment may be pending", with Check again as the
only way on, until Mesub says what became of it: a sign-in lost since, a 403, a
429, a 5xx or a page of your site's says nothing of it. Closing the window,
leaving the page or reloading it does not forget it, and Subscribe opens on it
again.

This does not cover:

- another tab, another browser or a wallet's own browser;
- another plan;
- a reload, when the browser refuses `sessionStorage`;
- a cancel, a resume or a close: one with no answer is checked in its window, and
  closing that window forgets it. The list then says what Mesub knows.

Your server knows every subscription of a customer: ask it before you offer a
plan again.

**What is kept in the tab.** `sessionStorage` holds one entry per plan, under
`mesub:sent:`: the subscription's id, the signed transaction and its signature,
the terms and theirs, the wallet's address, a cancel link and the date. No key,
and nothing that can pay again. It goes once the outcome is known, or with the
tab.

**When another customer signs in on that tab**, your server answers 404 for a
subscription that is not theirs: they see nothing of it and can subscribe. It
stays for the one who made it, until the new customer sends a payment for the
same plan. To clear it as a customer signs out, remove the entries: the next
customer finds nothing, and the one who left is no longer warned.

```ts
for (const key of Object.keys(sessionStorage)) {
    if (key.startsWith('mesub:sent:')) sessionStorage.removeItem(key);
}
```

- **Nobody signed in on your site** (your routes answer 401): the dialog says
  to sign in first and offers nothing to sign; the list says to sign in.
- **No wallet installed**: links to Phantom and Solflare, and Reload.
- **A wallet that cannot sign a message, or a transaction without sending
  it**: left out of the list, and named with what it lacks.
- **The wallet refuses** to connect, to sign the terms or to sign the
  transaction: nothing is submitted. Try again asks your server anew and shows
  the review again.
- **The terms expired** (`expires_at` passed, before or between the two
  signatures): your server is asked again and the review comes back with fresh
  terms. Stale terms are never signed nor submitted.
- **The wrong wallet** for a subscription being managed: it says which account
  the wallet is on and which one pays. Nothing is built or signed.
- **Nothing settled** (`reason` on submit or on a confirm): the widget branches
  on `reason_code`, never on the sentence. `transaction_expired` asks for a
  fresh transaction, as above, on submit, and builds a new one on a confirm.
  `nothing_landed` on submit, or `cancellation_not_landed`,
  `resume_not_landed` and `close_not_landed` on a confirm: the transaction may
  still land, so it says so and offers Check again, which sends nothing new.
  `resume_undated`, on a resume made around the end of a free trial: Check again too.
  `trial_over`, on one made after it: Subscribe again, which opens the checkout.
  `transaction_failed`: nothing was charged, and Try again. A code that says a
  payment did land (`earlier_subscription_running`, `subscription_remade`,
  `subscription_mismatch`): Mesub's reason and whom to contact, with no other
  try. `trial_unverified`, or a code Mesub added since, on a subscription still
  `pending`: it may be on Solana already, so Check again, never a second one. Any
  other code: Mesub's reason, as written, and Try again, with no word on the money.
- **Mesub refuses** to prepare it (409: already subscribed, not enough to pay
  the first period, plan closed...): its message, as written, but for those it
  words for you, the merchant (`lifetime_access_held`, `stopped_by_merchant`,
  the refusals of a trial), said to the customer instead. A 403
  `wallet_mismatch` asks for another wallet, a 429 says how long to wait.
  "Nothing was charged." is added, except where they may have paid before:
  `network_unavailable` (503, Try again), `transaction_refused`,
  `not_awaiting_signature` and `already_subscribed`. Only the last one offers another
  wallet: over the others, it would pay twice.
- **The plan cannot be read**: "Plan not found" on a 404 only; a 429 or a 5xx
  offers Try again.
- **The customer's clock is wrong**: times are counted on your server's, from
  the `Date` header. Your routes on another origin hide it from the browser
  unless you send `Access-Control-Expose-Headers: Date`: without it, a clock
  that is ahead costs one more approval, never the subscription.
- **The network fails or times out**: 15 seconds on reads and builds, with Try
  again. Submit and the confirms wait 90 seconds for the chain; past that, or
  on a 5xx, the outcome is unknown: "Payment may be pending" and Check again,
  which sends the same request and never a second payment.
- **Mesub is busy** (a 503 `unavailable` with `Retry-After`): on submit, too
  many at once and nothing was signed or sent, so the widget waits (2 seconds,
  10 at most) and sends the same request once more; still busy, it says how
  long to wait and offers Check again. **Pay now** refused that way holds its
  button with a countdown (about 20 seconds), says nothing was charged, then
  can be pressed again; preparing says when to try again.
- **Double clicks** open one dialog, prepare one subscription and ask the
  wallet once.

## Theming

`@mesub/react/styles.css` styles the widget only, through its `data-mesub-*`
attributes (no class names), and reads your `--mesub-*` custom properties
without ever setting them: set `--mesub-accent`, `--mesub-bg`, `--mesub-text`,
`--mesub-font` or `--mesub-radius` on `:root` to brand it. Dark mode is
`data-mesub-theme="dark"` on the widget or an ancestor, `"auto"` follows the
system, and `<MesubProvider theme="dark">` sets it on the widget for you. Under
480px the dialog is a bottom sheet, and motion follows
`prefers-reduced-motion`. Leave the stylesheet out to style the attributes
yourself.

The dialog is a native `<dialog>`; `data-mesub-step` says where it is: `plan`,
`wallet`, `review`, `approve`, `confirming`, `subscribed` when subscribing, and
`confirm`, `wallet`, `approve`, `confirming`, `done` when managing. The list is
`[data-mesub-subscriptions]`, with `data-mesub-state`, one
`[data-mesub-subscription]` per row, `[data-mesub-status]` and
`[data-mesub-action]`.

## Development

```sh
pnpm install
pnpm test          # in happy-dom, with Testing Library
pnpm typecheck
pnpm lint
pnpm build         # dist/, ESM and CJS, with declaration files
pnpm check:exports # resolves through import and require, starts with 'use client'
pnpm check:next    # builds a new Next.js app with it
```

CI runs all of it, the pre-push hook all but the last. [`playground/`](./playground)
runs the widget against a local back, with a merchant server that mounts the
routes.

### Releasing

A version tag on main publishes, once a reviewer approves: see
[RELEASING.md](./RELEASING.md) for the one-time setup, the checklist and the
compatibility rule with `@mesub/node`, and [CHANGELOG.md](./CHANGELOG.md) for
what changed.

## License

[MIT](./LICENSE)
