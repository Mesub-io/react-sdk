import { getBase58Decoder } from '@solana/kit';
import { feePayerOf } from '../src/wallet';

const base64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const base58 = (bytes: Uint8Array) => getBase58Decoder().decode(bytes);

describe('feePayerOf', () => {
    const payer = new Uint8Array(32).fill(5);
    const other = new Uint8Array(32).fill(6);

    it("reads a legacy message's first account", () => {
        const wire = Uint8Array.from([1, ...new Uint8Array(64), 1, 0, 1, 2, ...payer, ...other]);
        expect(feePayerOf(base64(wire))).toBe(base58(payer));
    });

    it('reads a versioned message past its version byte, with two signatures', () => {
        const wire = Uint8Array.from([
            2,
            ...new Uint8Array(128),
            0x80,
            2,
            0,
            1,
            2,
            ...payer,
            ...other,
        ]);
        expect(feePayerOf(base64(wire))).toBe(base58(payer));
    });

    it('answers null for what is not a transaction', () => {
        expect(feePayerOf(base64(Uint8Array.from([1, 2, 3])))).toBeNull();
        expect(feePayerOf('not base64!')).toBeNull();
    });
});
