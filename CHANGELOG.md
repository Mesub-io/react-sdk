# Changelog

Every change a merchant using `@mesub/react` can notice. Versions follow
[semver](https://semver.org); while the major is 0, a minor version (0.2.0)
may break the API and a patch (0.1.1) never does. Pull request numbers are
those of Mesub-io/react-sdk.

## 0.2.0 (2026-12-28)

- Ready for free trials, which Mesub does not serve yet: nothing of a trial shows
  until it does. The fixes below apply at once. A minor because two types grow, `MesubSubscriptionStatus`
  with `trialing` and `MesubStopReason` with `merchant`: a `switch` of yours
  that names every value needs the new ones.
- With `no_charge_until` on a checkout (a customer you let back over what they still
  held), the window says "No payment now", "Mesub will charge you nothing before" that
  date and when the next charge comes, from the review to the receipt. The button reads
  "Sign and subscribe", no longer "Sign and pay 10 USDC". `onSubscribed` and
  `subscribe()` then give a subscription with `no_charge_until`: nothing was paid, even
  when its `status` is `active`.
- A resume made around the end of a free trial offers what helps, no longer "Try again":
  "Check again" while Mesub cannot date it (`resume_undated`), with nothing new to sign,
  and "Subscribe again", which opens the checkout, once it came too late (`trial_over`).
- With `trial_days` on a checkout, the window says it is free for that long,
  when the first charge comes and that cancelling before then means Mesub charges nothing;
  the button reads "Start free trial", and no step says that something is paid.
  `onSubscribed` then gets a `trialing` subscription: it exists, nothing is paid.
- The list and Manage show a trial with its end and a Cancel, and a cancelled
  one for what it is. Periods of a subscription with a trial are counted in
  days, as in the terms. Once the trial's end is past, nothing says any more
  that Mesub will charge nothing, and a cancel that came after the first charge says
  that it was taken.
- The plan's screen says a trial is "For new subscribers", as it shows before the
  wallet is known: one that comes back has none, and the next screen says so.
- Resume follows `resume_until`, when the server says it: until that date, gone
  on it even on a page left open, and never offered on `null`. Access can run
  longer and stays shown; Close waits for it to end. A server that does not
  serve it is read as before.
- `MesubStopReason` also gains `trial_over`: a trial resumed from the wallet
  itself after its end. It is said as such, with Cancel and no Resume.
- Asking for a transaction says what the widget can do in the request's body,
  `features: ['signs-first', 'trial']`, on `POST /subscriptions` and
  `/subscriptions/:id/transaction` too. No new header, so nothing to allow in
  your CORS; the routes of `@mesub/node` 0.2.0 and before ignore it. A trial
  needs the routes of `@mesub/node` 0.3.0, which hand it on.
- `trial_client_outdated`, `trial_not_available` and `trial_length_unavailable`
  are said in the subscriber's words, and logged in the console with Mesub's.
- Cancelling with a payment missed says that access ends at once, no longer that
  it is kept until a date.
- A subscription its merchant stopped says so, and until when access runs; it
  cannot be resumed, even once cancelled, and subscribing again
  (`stopped_by_merchant`) says to contact the merchant.
- **In the same tab, a payment sent with no answer is checked before another one
  can be made for that plan.** Only Mesub's own word on that transaction ends
  "Payment may be pending". A 401, 403, 404, 429 or a sign-in page on Check again
  used to say "Nothing was charged." and offer another wallet. The tab remembers
  it over a closed window, a page left and a reload. Another tab, another plan, or
  a reload when the browser refuses `sessionStorage`, is not covered. A cancel,
  resume or close with no answer is checked too, as long as its window is open.
- Another customer who signs in on that tab sees nothing of that payment and can
  subscribe. An answer that comes in once the window is closed, or the session
  changed, is shown, and `onSubscribed` called, only when your server says the
  subscription is of whoever is signed in then; otherwise Subscribe opens on it. A
  window left open while somebody else signs in with a cookie still shows it: key the
  provider by the customer. The README says what the tab keeps, and how to clear it at
  sign-out.
- A submit Mesub has not settled yet (`trial_unverified`: the free trial is on
  Solana, its date not read yet), or a code it added since on a subscription still
  `pending`, is checked again. It used to say that it failed, and offer another try.
- `BuyButton`: when `fetch` changed before the link came, it is asked for once more, so
  that no customer gets another's. Nothing opens once the provider is unmounted.
- Such a payment can still be checked once its plan is taken down.
- A subscription that has ended by the time it is found, or gives no access, is
  said so: no "You are subscribed", and `onSubscribed` is not called.
- Builds in a new Next.js app: `next build` failed with `cacheComponents`, on by
  default, on `SubscribeButton` and `ManageSubscriptions`.
- Works in a Radix or shadcn/ui dialog, where clicks and scrolls were lost. The
  focus goes back to the button when the window closes, and Escape closes this
  window only.
- The review's next charge is the date the terms name: for a customer who comes
  back, it can be days away, not a period.
- When the transaction ends other subscriptions of the wallet, the review says so
  above the button, in the words of the terms.
- A computer whose clock is minutes ahead can subscribe.
- An error thrown by your `onSubscribed` reaches your console, and no longer
  shows a payment made as pending. It is called once per subscription.
- "Nothing was charged." is no longer said beside a reason that says a payment
  landed or may, nor is another wallet offered there; "Plan not found" is said on a 404 only.
- Nor is it said to a customer who may have paid already: refused as the checkout is
  prepared (`network_unavailable`, `transaction_refused`, `already_subscribed`), or once
  Mesub says that a transaction it sent expired. Mesub's words are shown alone, and
  another wallet is offered over `already_subscribed` only.
- The same when the checkout was settled meanwhile, paid from another tab maybe
  (`not_awaiting_signature` as its transaction is asked for).
- A customer with lifetime access is told so in their words.
- `SubscribeButton` and `BuyButton` follow a change of `plan` or `offer`;
  `BuyButton` can be pressed again after the way back from the checkout.
- `ManageButton` opens a subscription that will be charged before one that was
  cancelled.
- After Pay now, the list is read again for a minute, and shows the payment, two
  of them at once and a `fetch` that changed meanwhile included.
- Cancelling once the paid period is over promises no date of access. A parked
  subscription that was cancelled says so, a card says when it gives no access, and a
  cancelled one that was paid up speaks of no missed payment.
- One stopped for good whose deposit Mesub paid offers Cancel, the only way to
  close it and subscribe again.
- A subscription that is stopped, cancelled, late or on hold says that it gives no
  access, not that the customer has none: a lifetime purchase may let them in.
- An action already done elsewhere reads the list again; `manage(id)` answers for
  that subscription only; a late answer to a list, or to a Pay now, made with an earlier `fetch` is dropped.
- The README's `fetch` example is kept in `useCallback`: written in place, it has
  everything read again at each render. On a page that renders faster than your
  server answers, a list then stays on "Loading".
- Subscribing again over a cancelled subscription that can be resumed is titled "Your
  subscription is cancelled", no longer "Cannot subscribe", over the same Resume it.
- When two wallets in the browser hold the same address, Cancel, Resume and Close open
  the one last picked on your site, no longer the one installed first.

## 0.1.6 (2026-12-15)

- `BuyButton` and `useBuy`: sell an offer once (lifetime or pass) through a
  checkout link your server makes (Mesub-io/react-sdk#105). Needs
  `@mesub/node` 0.2.0, which mounts the offer, checkout and purchase routes.
- An offer or a purchase priced in a token off the vouched list shows its
  short mint beside the amount, "Buy for 1,000 DezX…B263", as the checkout
  names it, no longer a bare "Buy for 1,000" (#118). Reads the `mint` the
  widget routes of `@mesub/node` 0.2.0 serve; from an older server, the
  amount alone as before.
- `BuyButton` and `useBuy().buy()` open the checkout in a new tab, your page
  staying open behind it; when the browser blocks the tab, this one goes to the
  checkout instead. `target="same-tab"` always leaves the page, and
  `onCheckout` still takes the link and opens nothing (#115).
- An offer that cannot be bought now, stopped or past the paid purchases the
  project's tier allows (`available: false`), shows "Not available" on a
  disabled button, styled as such (#110, #112).
- A refused checkout is said in the buyer's words, not the API's: already
  bought for life (`offer_already_paid`, `lifetime_already_held`), no longer
  sold (`offer_archived`, `offer_stopped`), or not for sale right now
  (`purchase_cap_reached`) (#108).
- The provider's `purchases` option lists the customer's purchases in Manage,
  with `MesubPurchases` and `usePurchases()`; a pass says its end and the days
  left (#104).
- Ready for Mesub paying the network fee (Mesub-io/backend#742), so a wallet
  with no SOL can subscribe, cancel, resume and close. The review shows a
  `Network fee` row, in the plan's token, when the server's `costs` carry
  `token_fee`. A cancel, resume or close whose build answers `signs_first`
  (any truthy value) has the wallet sign it without sending it
  (`solana:signTransaction`) and posts it to `/subscriptions/:id/{action}/submit`
  of `@mesub/node`'s routes, which sends it; without it, the wallet signs,
  sends and confirms as before. The build's body says the widget can do it
  (`features: ['signs-first']`), which gates nothing. A wallet that can only sign is now offered for these, after
  the wallets that can send, which are always tried first; it is told to use
  another when the build wants it sent, and a transaction whose fee another
  account pays is never sent by the wallet. The approval says Mesub pays the
  fee, and on a resume that the wallet pays it in the plan's token. Needs
  `@mesub/node` with the submit routes: an older one is said to need an
  update.
- The deposit is promised back to the wallet only where the server says it
  comes back to the wallet (`deposit.comes_back_to`, Mesub-io/backend#742):
  the list's notes, the Close button, and the close dialog before and after.
  One Mesub paid says it goes back to Mesub; one whose holder this version
  does not name just says it can be closed. A server that does not serve
  `deposit` yet reads as the wallet's, as every deposit was before. A resume Mesub
  pays the fee of shows that fee, in the plan's token, before the wallet
  approves (`token_fee` of the build).

## 0.1.5 (2026-11-11)

- The dialog keeps its content height in in-app browsers that give a modal
  dialog none, such as Phantom's on iPhone: the sheet no longer fills the
  screen with gaps between its rows (#94).
- A checkout refused because the customer's own subscription to that plan is
  cancelled is no longer a dead end. While it still runs, "Resume it" resumes
  it with one approval in the wallet. Once it is over, "Close it and
  subscribe" closes it with one approval, then shows the review again, to
  subscribe as usual. If the resume or the close is refused, the checkout says
  why in that refusal's own words, with Try again when it is only for now (no
  answer, busy, too many requests, or a server error), else Close. Any other
  case keeps Mesub's message and Close, as does a server that does not yet
  name that subscription, or names one that is not this customer's cancelled
  subscription to that plan (#96).

## 0.1.4 (2026-11-11)

Works with the routes of `@mesub/node` 0.1.x, as before.

- On a phone, wallets are apps the browser cannot see. With no wallet found
  there, the widget no longer offers to install one: it offers "Open this
  page in your wallet", one link each for Phantom and Solflare, which reopen
  the page in the wallet's own browser, or lead to the app when it is not
  installed. Desktop keeps the Install links. `openInWalletUrl` on
  `MesubProvider` names the page to reopen; the current one by default
  (#90).
- The Phantom and Solflare links, on a phone or to install, show the wallets'
  own logos instead of letter tiles (#90).

## 0.1.3 (2026-11-09)

Works with the routes of `@mesub/node` 0.1.x, as before.

- `MesubBlockedReason` names the four causes the API serves that this release
  did not know: `receiver_account_needs_memo`,
  `receiver_account_confidential_only`, `mint_paused` and
  `mint_transfer_hook`. The widget words them as every other block: payments
  on hold, nothing for the subscriber to do (#84).
- `MesubSubscription` types `next_retry_number` and `retries_allowed`, as the
  routes of `@mesub/node` serve them. The payments and the charge to come read
  in the window carry `retry`, `period_start` and `amount_usd`; amounts are in
  the token's base units; `transaction_expires_at` may be null (#86).
- `useSubscriptions` gives `hasMore`: true when the customer holds more
  subscriptions than the server listed. `ManageSubscriptions` says so under
  its list, and the window no longer says "not subscribed" when the one to
  that plan may be among those left out (#86).
- When the server could not read a subscription's past payments
  (`payments_error`), its window says so in one line instead of showing none
  (#86).

## 0.1.2 (2026-10-21)

Works with the routes of `@mesub/node` 0.1.x, as before. Also brings the
changes of 0.1.1 to npm: 0.1.1 was tagged but never reached npm, its release
stopped by npm before publishing.

- A plan's end is shown with its exact time, in UTC: `Oct 20, 2026, 23:59 UTC`,
  never the day alone, also on a plan that ends at the end of a day. The same
  for every subscriber, whatever their zone, on the plan, the review, the
  receipt, the subscription's detail and the resume dialog (#81).

## 0.1.1 (2026-10-20, never published to npm)

Works with the routes of `@mesub/node` 0.1.x, as before.

- `chain` defaults to `solana:mainnet`, where Mesub runs. Under 0.1.0 a
  provider without `chain` had the wallet sign for another network than
  Mesub's plans (#77).

## 0.1.0 (2026-10-16)

The first version published to npm. Requires React 18 or 19, and on your
server the routes of `@mesub/node` 0.1.x.

### Provider

- `<MesubProvider endpoint>` points the widget at the routes `@mesub/node`
  mounts on your server (`mesubRoutes`, `mesubRouteHandlers`). It never talks
  to Mesub and holds no key; the customer has no Mesub account, and who they
  are comes from your own login (#30).
- Requests go with `credentials: 'include'`, so your session cookie travels;
  `fetch` takes your own function, to add a bearer token or headers (#30).
- `chain` is the network the wallet signs for, `solana:devnet` by default or
  `solana:mainnet`, matching your plans' `network` (#16, #68).
- `theme` (`light`, `dark` or `auto`) and `manageUrl`, where "Cancel any
  time" leads once subscribed: your page, Mesub's by default, `null` for no
  button (#30, #67).
- The build starts with `'use client'`, for Next.js's App Router.

### Subscribe

- `<SubscribeButton plan>` opens one dialog from the plan to the receipt: the
  plan, a Wallet Standard wallet that can sign, a review of what it costs
  (price, next charge, paying wallet, the deposit returned on close, the
  network fee, the terms), two approvals, then the confirmation;
  `onSubscribed` fires once it landed (#11, #20, #22, #30).
- `useSubscribe(plan)` opens the same dialog from a button of your own, with
  `state`, `subscription` and `signature` (#30).
- The wallet signs the terms (`solana:signMessage`), then the transaction
  without sending it (`solana:signTransaction`); Mesub co-signs and sends it.
  Once the terms are signed a fresh transaction is asked for
  (`POST /subscriptions/:id/transaction`), and from a server whose routes
  predate it the review's transaction is signed (#52).
- A transaction that expired before it was sent (`transaction_expired`) is
  replaced once for the same subscription and signed again; one the wallet
  held past its `transaction_expires_at` is replaced before it is submitted,
  counted on your server's clock (#62).
- The plan's end date is shown, and a plan that ends before a second charge
  can run reads as a single charge, with the date its access runs to (#46,
  #48).
- The token's symbol, image and dollar value come from the plan; an
  unverified token never reads as a stablecoin Mesub vouches for, and large
  token prices are shortened (#54, #56).
- Switching wallet inside the dialog (#28).

### Manage

- `<ManageButton plan>` opens the customer's subscription to that plan in the
  Mesub window: how it stands, what is charged next, the latest payments with
  their receipts, and the one thing it allows now. Without `plan`, their live
  subscription whatever its plan (#30, #44, #67).
- `<ManageSubscriptions>` lists the signed-in customer's subscriptions in a
  page of yours, and `useSubscriptions()` gives the same for a list of your
  own: `state`, `subscriptions` (each with `action` and `payable`), `error`,
  `reload`, `manage(id)` and `payNow(id)` (#30).
- Cancel, Resume and Close: your server builds the transaction, the wallet
  signs and sends it (`solana:signAndSendTransaction`), its signature goes to
  the matching `/confirm`. Close follows `closable`, and shows **Close from**
  and the date of `closable_from` until then; none is offered on a
  subscription closed elsewhere (#30, #60, #62).
- Only the wallet that pays a subscription can sign for it: one already
  connected is found without a prompt, the wrong one is named with the one
  that pays (#30).
- Why a payment is late (`late_reason`), why one stopped (`stop_reason`), and
  the hour of a charge that is close (#36, #40, #62).
- One whose charges are held for a cause that is not the customer's
  (`blocked_since`) says so in one line, never naming the cause, and offers
  no Pay now meanwhile (#52).
- The window and the list have the checkout's look (#67).

### Pay now

- A late (`unpaid`) subscription shows **Pay now** when paying can succeed:
  the missed period is paid at once, with nothing to sign, through
  `POST /subscriptions/:id/retry` (`subscriptions.retry` of `@mesub/node`).
  Not on a paused one, on a wallet that no longer approves it, nor past its
  date to pay by. What came of it is said under the button; on Free, the card
  shows the date to pay by (#50).
- Refused because Mesub is busy (503 `unavailable`), the button holds with a
  countdown of about 20 seconds, says nothing was charged, then can be pressed
  again (#65).

### Errors and states

- Each state has its own screen and says whether anything moved: "Nothing
  was charged." only when nothing can have landed. Nobody signed in (your
  routes answer 401), no wallet installed, a wallet that lacks a feature, a
  wallet refusing, terms that expired, the wrong wallet (#30).
- The widget branches on `reason_code`, never on Mesub's sentence:
  `transaction_expired` asks for a fresh transaction, `nothing_landed` and
  the `*_not_landed` codes offer Check again, which sends nothing new (#62).
- Mesub's refusals (409) are shown as written; a 403 `wallet_mismatch` asks
  for another wallet, a 429 says how long to wait. Attempt outcomes and
  reasons are read in lowercase snake case (#34, #38, #58).
- Reads and builds time out after 15 seconds, submit and the confirms after
  90: past that, or on a 5xx, "Payment may be pending" and Check again, never
  a second payment (#14, #30).
- A 503 `unavailable` on submit (too many at once, nothing signed or sent):
  the widget waits as `Retry-After` says (2 seconds, 10 at most) and sends the
  same request once more, then says how long to wait (#65).
- Double clicks open one dialog, prepare one subscription and ask the wallet
  once.

### Theming

- `@mesub/react/styles.css` styles the widget only, through its
  `data-mesub-*` attributes, no class names. It reads `--mesub-accent`,
  `--mesub-bg`, `--mesub-text`, `--mesub-font` and `--mesub-radius` without
  setting them. Dark mode by `data-mesub-theme`, a bottom sheet under 480px,
  motion that follows `prefers-reduced-motion` (#22, #26, #42).
- The dialog is a native `<dialog>`, and `data-mesub-step`,
  `data-mesub-state` and the list's attributes say where it is, for styles
  and tests of your own (#30).

### Requirements

- React 18 or 19 (peer dependency, tested on both). Nothing Solana to install
  on your side: `@solana/kit` and `@wallet-standard/react` come with it.
- `@mesub/node` 0.1.x on your server, with its widget routes mounted:
  `GET /plans/:slug`, `GET /subscriptions`, `GET /subscriptions/:id`,
  `POST /subscriptions`, `/transaction`, `/submit`, `/retry`, and `/cancel`,
  `/resume`, `/close` with their `/confirm`.

### Releases and CI

- Published from a version tag on main only, after a reviewer approves the
  `npm` environment, with npm provenance and no npm token stored (#70).
- CI runs lint, format, typecheck, tests, build and the exports check, and
  the tests and typecheck again on React 18 (#24).
