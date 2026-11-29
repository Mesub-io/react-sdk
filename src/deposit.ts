import type { MesubDeposit } from './types';

/**
 * Whether closing gives the deposit back to the subscriber's wallet: only
 * when the server says so (Mesub-io/backend#742). Mesub gets back a deposit it
 * paid; a holder this version does not name, or none said, is not the wallet.
 */
export function backToWallet(deposit: MesubDeposit | null | undefined): boolean {
    return deposit?.comes_back_to === 'wallet';
}

const toMesub = (deposit: MesubDeposit | null | undefined) => deposit?.comes_back_to === 'mesub';

/** Every sentence the widget says of a deposit, by who gets it back. */
export const DEPOSIT = {
    /** The button that closes one. */
    closeLabel: (deposit: MesubDeposit | null | undefined) =>
        backToWallet(deposit) ? 'Close and get the deposit back' : 'Close subscription',
    /** After a sentence that says it can be closed now. */
    closeNow: (deposit: MesubDeposit | null | undefined) =>
        backToWallet(deposit) ? 'Close it to get its deposit back.' : 'You can close it.',
    /** After a sentence that says it can be closed once it ends. */
    closeOnceEnded: (deposit: MesubDeposit | null | undefined) =>
        backToWallet(deposit)
            ? 'Close it once it ends to get its deposit back.'
            : 'You can close it once it ends.',
    /** What closing does, before anything is signed. */
    closing: (deposit: MesubDeposit | null | undefined) =>
        backToWallet(deposit)
            ? 'It is over. Closing it returns its deposit to your wallet.'
            : toMesub(deposit)
              ? 'It is over. Closing it returns its deposit to Mesub, which paid it.'
              : 'It is over. Closing it ends it for good.',
    /** Once closed. */
    closed: (deposit: MesubDeposit | null | undefined) =>
        backToWallet(deposit)
            ? 'Its deposit is back in your wallet.'
            : toMesub(deposit)
              ? 'Its deposit went back to Mesub, which paid it.'
              : 'It is closed.',
} as const;
