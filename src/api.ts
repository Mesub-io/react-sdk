import { MesubClientError } from './errors';
import type {
    MesubAction,
    MesubPayment,
    MesubOffer,
    MesubPlan,
    MesubPurchase,
    MesubPurchaseList,
    MesubSubscription,
    MesubSubscriptionDetail,
    MesubSubscriptionList,
    MesubUpcoming,
    PreparedSubscription,
    Settled,
    WalletTransaction,
} from './types';

// Reads and builds answer at once.
export const REQUEST_TIMEOUT_MS = 15_000;
// Submit and the confirms wait for the chain: about a minute.
export const CHAIN_TIMEOUT_MS = 90_000;

/**
 * What this widget can do that the server serves only when asked, sent in the
 * body (`features`) of every request that has a transaction built: it can have
 * the wallet sign first and submit it, when Mesub pays the fee
 * (Mesub-io/backend#742), and it can show a free trial. Mesub builds no trial
 * for a widget that does not say `trial`, so the routes of `@mesub/node` hand
 * that one on. In the body, not a header: a header would need the site's CORS
 * to allow it. Routes that predate a feature ignore the field.
 */
export const CLIENT_FEATURES = ['signs-first', 'trial'] as const;

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface ApiOptions {
    // Where the merchant mounted the routes of @mesub/node: "/api/mesub".
    endpoint: string;
    fetch?: FetchLike | undefined;
}

/** The routes `@mesub/node` mounts on the merchant's server. Nothing here reaches Mesub. */
export interface MesubApi {
    plan(slug: string): Promise<MesubPlan>;
    subscriptions(): Promise<MesubSubscriptionList>;
    // One of them with its latest charges.
    subscription(id: string): Promise<MesubSubscriptionDetail>;
    prepare(plan: string, wallet: string): Promise<PreparedSubscription>;
    // A fresh transaction for a checkout still to sign (Mesub-io/backend#427), with the terms it names.
    transaction(id: string): Promise<PreparedSubscription>;
    submit(id: string, signed: { transaction: string; terms_signature: string }): Promise<Settled>;
    build(action: MesubAction, id: string): Promise<WalletTransaction>;
    confirm(action: MesubAction, id: string, signature: string): Promise<Settled>;
    // Sends what the wallet signed without sending, when the build said `signs_first`
    // (Mesub-io/backend#742). Answered as the confirm is; the same one sent again is settled again.
    submitSigned(action: MesubAction, id: string, transaction: string): Promise<Settled>;
    // Pays a late payment now (Mesub-io/backend#354): nothing to sign, the outcome comes with the pull.
    payNow(id: string): Promise<MesubSubscription>;
    // An offer sold once, public as a plan is.
    offer(id: string): Promise<MesubOffer>;
    // A checkout link for the signed-in customer: the page to send them to.
    checkout(offer: string): Promise<{ url: string }>;
    // The signed-in customer's paid purchases, newest first.
    purchases(): Promise<MesubPurchaseList>;
}

/**
 * When each transaction answered dies, on this browser's clock: from its
 * `transaction_expires_at` (Mesub-io/backend#471), held beside the answer.
 */
const deadlines = new WeakMap<object, number>();
/** When the terms an answer carries expire, on this clock, the same way. */
const termsDeadlines = new WeakMap<object, number>();

/** When that answer's transaction stops landing, on this clock. Null when nobody said. */
export function deadlineOf(answer: object): number | null {
    return deadlines.get(answer) ?? null;
}

/** When the terms of that answer expire, on this clock. Null when nobody said. */
export function termsDeadlineOf(answer: object): number | null {
    return termsDeadlines.get(answer) ?? null;
}

/**
 * `transaction_expires_at` on this clock. A visitor's clock can be off by
 * minutes, so the time left is counted against the server's `Date` when the
 * browser may read it, minus the second that header rounds away: it errs
 * early, as Mesub's estimate does. Without it, this clock is trusted unless it
 * says the transaction was dead on arrival: then the clock is wrong, and the
 * chain will say when it expires.
 */
function dyingAt(expiresAt: unknown, served: string | null, received: number): number | null {
    const at = typeof expiresAt === 'string' ? Date.parse(expiresAt) : Number.NaN;
    if (Number.isNaN(at)) return null;
    const now = served === null ? Number.NaN : Date.parse(served);
    const until = Number.isNaN(now) ? at : received + (at - now) - 1000;
    return until > received ? until : null;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

/** The fewest charges a server lists when it lists them all: under it, the list is whole. */
const LISTED_AT_MOST = 5;

/**
 * What was paid since the subscription began. `paid` is the server's own
 * total. A server that predates it only sums the charges it lists
 * (`listed_paid`): that is the total only while the list is whole.
 */
function paidOf(answer: Record<string, unknown>): MesubSubscriptionDetail['paid'] {
    const read = (value: unknown) =>
        isObject(value) && typeof value.count === 'number'
            ? { count: value.count, amount: typeof value.amount === 'string' ? value.amount : null }
            : null;
    const total = read(answer.paid);
    if (total) return total;

    const whole = Array.isArray(answer.payments) && answer.payments.length < LISTED_AT_MOST;
    return whole ? read(answer.listed_paid) : null;
}

/** Why the server could not read the payments, when it says so in a shape the widget reads. */
function paymentsErrorOf(
    answer: Record<string, unknown>,
): MesubSubscriptionDetail['payments_error'] {
    const error = answer.payments_error;
    return isObject(error) && typeof error.code === 'string' && typeof error.message === 'string'
        ? { code: error.code, message: error.message }
        : null;
}

export function createApi(options: ApiOptions): MesubApi {
    const base = options.endpoint.replace(/\/+$/, '');
    // Read at call time, so a fetch stubbed after the client is built is still used.
    const doFetch: FetchLike = options.fetch ?? ((input, init) => globalThis.fetch(input, init));

    async function request(
        method: 'GET' | 'POST',
        path: string,
        body: unknown,
        timeout: number,
    ): Promise<Record<string, unknown>> {
        const headers: Record<string, string> = { Accept: 'application/json' };
        // The routes refuse a POST that is not JSON, even one with nothing to say.
        if (method === 'POST') headers['Content-Type'] = 'application/json';

        const late = `No answer within ${timeout / 1000} seconds.`;
        const controller = new AbortController();
        let timer: ReturnType<typeof setTimeout> | undefined;
        // Raced too, since a custom fetch may ignore the signal.
        const deadline = new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
                reject(new MesubClientError(late, null, 'timeout'));
                controller.abort();
            }, timeout);
        });

        async function send(): Promise<Record<string, unknown>> {
            let response: Response;
            try {
                response = await doFetch(`${base}${path}`, {
                    method,
                    headers,
                    ...(method === 'POST' && { body: JSON.stringify(body ?? {}) }),
                    // The merchant's own session cookie says who is asking.
                    credentials: 'include',
                    signal: controller.signal,
                });
            } catch (error) {
                if (controller.signal.aborted) throw new MesubClientError(late, null, 'timeout');
                throw new MesubClientError('Could not reach the server.', null, 'network', {
                    cause: error,
                });
            }

            let answer: unknown;
            try {
                answer = await response.json();
            } catch {
                answer = undefined;
            }

            if (!response.ok) throw refusal(response, answer);
            if (!isObject(answer)) {
                // A page instead of JSON: the routes are not mounted at `endpoint`.
                throw new MesubClientError(
                    `${base}${path} did not answer as the @mesub/node routes do.`,
                    response.status,
                    'bad_response',
                );
            }
            const served = response.headers.get('Date');
            const received = Date.now();
            const until = dyingAt(answer.transaction_expires_at, served, received);
            if (until !== null) deadlines.set(answer, until);
            // The terms too, but kept when dead on arrival: the checkout tells a wrong clock by it.
            const ends = isObject(answer.terms)
                ? Date.parse(String(answer.terms.expires_at))
                : Number.NaN;
            if (!Number.isNaN(ends)) {
                const now = Date.parse(served ?? '');
                termsDeadlines.set(answer, Number.isNaN(now) ? ends : received + (ends - now));
            }
            return answer;
        }

        try {
            // The body is read inside the race: a hung body times out too.
            return await Promise.race([send(), deadline]);
        } finally {
            clearTimeout(timer);
        }
    }

    const at = (id: string) => `/subscriptions/${encodeURIComponent(id)}`;

    /** What a submit or a confirm settled. Without its subscription, it is not the routes' answer. */
    async function settle(path: string, body: unknown): Promise<Settled> {
        const answer = await request('POST', path, body, CHAIN_TIMEOUT_MS);
        if (isObject(answer.subscription)) return answer as unknown as Settled;
        throw new MesubClientError(
            `${base}${path} did not answer as the @mesub/node routes do.`,
            200,
            'bad_response',
        );
    }

    return {
        plan: async (slug) =>
            (await request(
                'GET',
                `/plans/${encodeURIComponent(slug)}`,
                undefined,
                REQUEST_TIMEOUT_MS,
            )) as unknown as MesubPlan,
        subscriptions: async () => {
            const answer = await request('GET', '/subscriptions', undefined, REQUEST_TIMEOUT_MS);
            return {
                subscriptions: Array.isArray(answer.subscriptions)
                    ? (answer.subscriptions as MesubSubscription[])
                    : [],
                // An older server does not say: read as whole.
                has_more: answer.has_more === true,
            };
        },
        subscription: async (id) => {
            const answer = await request('GET', at(id), undefined, REQUEST_TIMEOUT_MS);
            return {
                subscription: answer.subscription as MesubSubscription,
                upcoming: Array.isArray(answer.upcoming)
                    ? (answer.upcoming as MesubUpcoming[])
                    : [],
                payments: Array.isArray(answer.payments)
                    ? (answer.payments as MesubPayment[])
                    : null,
                paid: paidOf(answer),
                payments_error: paymentsErrorOf(answer),
            };
        },
        prepare: async (plan, wallet) =>
            (await request(
                'POST',
                '/subscriptions',
                { plan, wallet, features: CLIENT_FEATURES },
                REQUEST_TIMEOUT_MS,
            )) as unknown as PreparedSubscription,
        transaction: async (id) =>
            (await request(
                'POST',
                `${at(id)}/transaction`,
                { features: CLIENT_FEATURES },
                REQUEST_TIMEOUT_MS,
            )) as unknown as PreparedSubscription,
        submit: (id, signed) =>
            settle(`${at(id)}/submit`, {
                transaction: signed.transaction,
                terms_signature: signed.terms_signature,
            }),
        build: async (action, id) =>
            (await request(
                'POST',
                `${at(id)}/${action}`,
                { features: CLIENT_FEATURES },
                REQUEST_TIMEOUT_MS,
            )) as unknown as WalletTransaction,
        payNow: async (id) => {
            const answer = await request('POST', `${at(id)}/retry`, {}, REQUEST_TIMEOUT_MS);
            return answer.subscription as MesubSubscription;
        },
        confirm: (action, id, signature) => settle(`${at(id)}/${action}/confirm`, { signature }),
        offer: async (id) =>
            (await request(
                'GET',
                `/offers/${encodeURIComponent(id)}`,
                undefined,
                REQUEST_TIMEOUT_MS,
            )) as unknown as MesubOffer,
        checkout: async (offer) => {
            const answer = await request(
                'POST',
                `/offers/${encodeURIComponent(offer)}/checkout`,
                {},
                REQUEST_TIMEOUT_MS,
            );
            if (typeof answer.url !== 'string' || !/^https?:\/\//.test(answer.url)) {
                throw new MesubClientError(
                    'The server answered no checkout link.',
                    200,
                    'bad_response',
                );
            }
            return { url: answer.url };
        },
        purchases: async () => {
            const answer = await request('GET', '/purchases', undefined, REQUEST_TIMEOUT_MS);
            return {
                purchases: Array.isArray(answer.purchases)
                    ? (answer.purchases as MesubPurchase[])
                    : [],
                has_more: answer.has_more === true,
            };
        },
        submitSigned: (action, id, transaction) =>
            settle(`${at(id)}/${action}/submit`, { transaction }),
    };
}

/** `{ error: { code, message } }`, as the routes refuse. */
function refusal(response: Response, answer: unknown): MesubClientError {
    const error = isObject(answer) && isObject(answer.error) ? answer.error : null;
    const message =
        typeof error?.message === 'string' && error.message !== ''
            ? error.message
            : `The server answered ${response.status}.`;
    const seconds = Number(response.headers.get('Retry-After'));

    return new MesubClientError(
        message,
        response.status,
        typeof error?.code === 'string' ? error.code : null,
        {
            retryAfter: Number.isFinite(seconds) && seconds > 0 ? seconds : null,
            details: detailsOf(answer, error),
        },
    );
}

/** The fields a refusal adds to its code and message, in `error` or beside it: `error`'s win. */
function detailsOf(
    answer: unknown,
    error: Record<string, unknown> | null,
): Record<string, unknown> {
    const details: Record<string, unknown> = {};
    if (isObject(answer)) {
        for (const [key, value] of Object.entries(answer))
            if (key !== 'error') details[key] = value;
    }
    for (const [key, value] of Object.entries(error ?? {})) {
        if (key !== 'code' && key !== 'message') details[key] = value;
    }
    return details;
}

/** Nothing answered: the network failed or the wait ran out. */
export function unreachable(error: unknown): boolean {
    return error instanceof MesubClientError && error.status === null;
}

/**
 * Mesub is busy, said with a wait: a 503 `unavailable` with `Retry-After`
 * (Mesub-io/backend#505). Too many submits at once (2 s) or a Pay now the
 * queue refused (20 s): nothing was signed, sent or queued. The seconds to
 * wait, or null for any other error.
 */
export function busyFor(error: unknown): number | null {
    if (!(error instanceof MesubClientError)) return null;
    if (error.status !== 503 || error.code !== 'unavailable') return null;
    return error.retryAfter;
}

/** The merchant's server says nobody is signed in on its site. */
export function signedOut(error: unknown): boolean {
    return error instanceof MesubClientError && error.status === 401;
}

/**
 * An answer that says nothing of what was sent: none, a 5xx, a page instead of
 * JSON (a sign-in page after a redirect), or a 408 or 429, which a limit in
 * front answers without a look at it.
 */
export function unsaid(error: unknown): boolean {
    if (!(error instanceof MesubClientError)) return true;
    const { status } = error;
    return status === null || status < 400 || status >= 500 || status === 408 || status === 429;
}

/** No such route: a server whose `@mesub/node` predates it. An unknown subscription names its code. */
export function routeMissing(error: unknown): boolean {
    if (!(error instanceof MesubClientError)) return false;
    return (
        error.status === 405 || (error.status === 404 && error.code !== 'subscription_not_found')
    );
}
