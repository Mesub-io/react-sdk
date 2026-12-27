import { getBase58Decoder } from '@solana/kit';
import { getWalletFeature, type UiWallet } from '@wallet-standard/react';

// The few Wallet Standard shapes used here, read off the wallet itself.
export interface WalletAccount {
    readonly address: string;
    readonly chains: readonly string[];
}

interface ConnectFeature {
    connect(input?: { silent?: boolean }): Promise<{ accounts: readonly WalletAccount[] }>;
}

interface SignMessageFeature {
    signMessage(
        ...inputs: { account: WalletAccount; message: Uint8Array }[]
    ): Promise<readonly { signedMessage: Uint8Array; signature: Uint8Array }[]>;
}

interface SignTransactionFeature {
    signTransaction(
        ...inputs: { account: WalletAccount; chain: string; transaction: Uint8Array }[]
    ): Promise<readonly { signedTransaction: Uint8Array }[]>;
}

interface SignAndSendFeature {
    signAndSendTransaction(
        ...inputs: { account: WalletAccount; chain: string; transaction: Uint8Array }[]
    ): Promise<readonly { signature: Uint8Array }[]>;
}

/** A Wallet Standard chain, such as `solana:mainnet` or `solana:devnet`. */
export type SolanaChain = `solana:${string}`;

/** The wallet and the account of it that signs. */
export interface Signer {
    wallet: UiWallet;
    account: WalletAccount;
}

/**
 * Subscribing signs the terms, then the transaction without sending it: Mesub
 * co-signs and sends. Managing sends one transaction from the wallet itself,
 * or signs it only when Mesub pays its fee and sends it (Mesub-io/backend#742).
 */
export type Purpose = 'subscribe' | 'manage';

/** Each entry is needed; a list in it is any one of its features. */
const NEEDS: Record<Purpose, readonly (string | readonly string[])[]> = {
    subscribe: ['solana:signMessage', 'solana:signTransaction'],
    // Which one is needed is known once the transaction is built.
    manage: [['solana:signAndSendTransaction', 'solana:signTransaction']],
};

const IN_WORDS: Record<string, string> = {
    'solana:signMessage': 'sign a message',
    'solana:signTransaction': 'sign a transaction without sending it',
    'solana:signAndSendTransaction': 'send a transaction',
};

const isSolana = (chain: string) => chain.startsWith('solana:');

/** A wallet that can hand over a Solana account. */
export function isSolanaWallet(wallet: UiWallet): boolean {
    return wallet.chains.some(isSolana) && wallet.features.includes('standard:connect');
}

/** Whether the wallet has that feature. */
export function hasFeature(wallet: UiWallet, feature: string): boolean {
    return (wallet.features as readonly string[]).includes(feature);
}

/** A feature in words: `send a transaction`. */
export function inWords(feature: string): string {
    return IN_WORDS[feature] ?? feature;
}

/** What the wallet cannot do for that purpose, in words. Empty when it can do it all. */
export function lacking(wallet: UiWallet, purpose: Purpose): string[] {
    const has = (feature: string) => hasFeature(wallet, feature);
    return NEEDS[purpose]
        .filter((need) => (typeof need === 'string' ? !has(need) : !need.some(has)))
        .map((need) => (typeof need === 'string' ? [need] : need).map(inWords).join(' or '));
}

export function usable(wallet: UiWallet, purpose: Purpose): boolean {
    return isSolanaWallet(wallet) && lacking(wallet, purpose).length === 0;
}

/**
 * Whether the wallet can only sign a transaction without sending it: it can
 * manage a subscription only when Mesub pays the fee (Mesub-io/backend#742),
 * which is known once the transaction is built.
 */
export function signsOnly(wallet: UiWallet): boolean {
    return (
        hasFeature(wallet, 'solana:signTransaction') &&
        !hasFeature(wallet, 'solana:signAndSendTransaction')
    );
}

/**
 * The wallets in the order they are offered for that purpose: to manage, one
 * that can send comes before one that can only sign, whatever else.
 */
export function ranked(wallets: readonly UiWallet[], purpose: Purpose): UiWallet[] {
    if (purpose !== 'manage') return [...wallets];
    return [...wallets].sort((a, b) => Number(signsOnly(a)) - Number(signsOnly(b)));
}

/** The wallet said no, or answered nothing: shown in its own words. */
export class WalletError extends Error {
    constructor(
        message: string,
        readonly wallet: string,
    ) {
        super(message);
    }
}

const said = (wallet: UiWallet, refusal: unknown) =>
    `${wallet.name} said: ${refusal instanceof Error ? refusal.message : String(refusal)}`;

const fromBase64 = (text: string) => Uint8Array.from(atob(text), (char) => char.charCodeAt(0));

function toBase64(bytes: Uint8Array): string {
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary);
}

/**
 * The wallet's Solana accounts. Never `standard:disconnect` first: on a dApp it
 * would also end the merchant's own wallet connection, which shares this origin.
 * Called as a method: a wallet may rely on `this`.
 */
export async function connectAccounts(
    wallet: UiWallet,
    silent = false,
): Promise<readonly WalletAccount[]> {
    const feature = getWalletFeature(wallet, 'standard:connect') as ConnectFeature;
    const { accounts } = await feature.connect(silent ? { silent: true } : undefined);
    return accounts.filter((account) => account.chains.some(isSolana));
}

const LAST_WALLET_KEY = 'mesub:last-wallet';

/** The wallet last picked on this site, by name. Null when none was, or storage is refused. */
export function lastWallet(): string | null {
    try {
        return localStorage.getItem(LAST_WALLET_KEY);
    } catch {
        return null;
    }
}

export function rememberWallet(name: string) {
    try {
        localStorage.setItem(LAST_WALLET_KEY, name);
    } catch {
        // Storage refused: the next pick is only offered in another order.
    }
}

/**
 * The installed wallet already showing `address` to this site, asked silently:
 * a wallet that is not authorised here shows no prompt. Null when none does.
 * Two wallets can hold one address: the one last picked here is asked first.
 */
export async function findConnected(
    wallets: readonly UiWallet[],
    address: string,
    purpose: Purpose,
): Promise<Signer | null> {
    const shows = (wallet: UiWallet) => wallet.accounts.some((entry) => entry.address === address);
    const last = lastWallet();
    const picked = (wallet: UiWallet) => wallet.name === last;
    // To manage, a wallet that can send is asked before one that can only sign, whichever shows it.
    const capable = ranked(
        wallets
            .filter((wallet) => usable(wallet, purpose))
            .sort((a, b) => Number(shows(b)) - Number(shows(a)))
            .sort((a, b) => Number(picked(b)) - Number(picked(a))),
        purpose,
    );

    for (const wallet of capable) {
        const accounts = await connectAccounts(wallet, true).catch(() => []);
        const account = accounts.find((entry) => entry.address === address);
        if (account) return { wallet, account };
    }
    return null;
}

/** Signs the text's UTF-8 bytes and returns the signature in base58. */
export async function signText({ wallet, account }: Signer, text: string): Promise<string> {
    const feature = getWalletFeature(wallet, 'solana:signMessage') as SignMessageFeature;
    let output;
    try {
        [output] = await feature.signMessage({ account, message: new TextEncoder().encode(text) });
    } catch (refusal) {
        throw new WalletError(said(wallet, refusal), wallet.name);
    }
    if (!output) throw new WalletError(`${wallet.name} returned no signature.`, wallet.name);
    return getBase58Decoder().decode(output.signature);
}

/**
 * Has the wallet sign the base64 transaction WITHOUT sending it, and returns
 * it signed, in base64, with its id when the wallet is its first signer.
 */
export async function signOnly(
    { wallet, account }: Signer,
    chain: SolanaChain,
    transaction: string,
): Promise<{ transaction: string; signature: string | null }> {
    const feature = getWalletFeature(wallet, 'solana:signTransaction') as SignTransactionFeature;
    let output;
    try {
        [output] = await feature.signTransaction({
            account,
            chain,
            transaction: fromBase64(transaction),
        });
    } catch (refusal) {
        throw new WalletError(said(wallet, refusal), wallet.name);
    }
    if (!output) throw new WalletError(`${wallet.name} returned no transaction.`, wallet.name);
    return {
        transaction: toBase64(output.signedTransaction),
        signature: firstSignature(output.signedTransaction),
    };
}

/** Has the wallet sign AND send the base64 transaction, and returns its signature in base58. */
export async function signAndSend(
    { wallet, account }: Signer,
    chain: SolanaChain,
    transaction: string,
): Promise<string> {
    const feature = getWalletFeature(wallet, 'solana:signAndSendTransaction') as SignAndSendFeature;
    let output;
    try {
        [output] = await feature.signAndSendTransaction({
            account,
            chain,
            transaction: fromBase64(transaction),
        });
    } catch (refusal) {
        throw new WalletError(said(wallet, refusal), wallet.name);
    }
    if (!output) throw new WalletError(`${wallet.name} returned no signature.`, wallet.name);
    return getBase58Decoder().decode(output.signature);
}

/** A compact-u16, as the wire writes counts: its value and its length, or null. */
function shortVec(wire: Uint8Array, at: number): { value: number; length: number } | null {
    let value = 0;
    for (let index = 0; index < 3; index++) {
        const byte = wire[at + index];
        if (byte === undefined) return null;
        value |= (byte & 0x7f) << (7 * index);
        if ((byte & 0x80) === 0) return { value, length: index + 1 };
    }
    return null;
}

/**
 * Who pays the base64 transaction's fee: its message's first account, base58.
 * Null when it cannot be read as a transaction.
 */
export function feePayerOf(transaction: string): string | null {
    let wire: Uint8Array;
    try {
        wire = fromBase64(transaction);
    } catch {
        return null;
    }
    const signatures = shortVec(wire, 0);
    if (!signatures) return null;
    let at = signatures.length + 64 * signatures.value;
    // A versioned message starts with its version, high bit set.
    if ((wire[at] ?? 0) & 0x80) at += 1;
    at += 3; // The header: required signatures, read-only signed, read-only unsigned.
    const keys = shortVec(wire, at);
    if (!keys || keys.value === 0) return null;
    at += keys.length;
    const payer = wire.subarray(at, at + 32);
    return payer.length === 32 ? getBase58Decoder().decode(payer) : null;
}

/**
 * A transaction's id is its first signature: one count byte, then 64 bytes.
 * Null while that slot is empty, which is Mesub's to fill when it pays the fee.
 */
function firstSignature(wire: Uint8Array): string | null {
    const signature = wire.subarray(1, 65);
    if (signature.length < 64 || signature.every((byte) => byte === 0)) return null;
    return getBase58Decoder().decode(signature);
}
