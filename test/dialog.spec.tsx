import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MesubProvider, SubscribeButton } from '../src';
import { ENDPOINT, json, plan, server } from './helpers';

/** The window over a page that has its own: Radix, shadcn/ui, or a keyboard on a button. */

async function open() {
    render(
        <MesubProvider
            endpoint={ENDPOINT}
            fetch={server({ 'GET /plans/pro': () => json(200, plan) })}
        >
            <SubscribeButton plan="pro" />
        </MesubProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Subscribe' }));
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByRole('button', { name: 'Continue with a wallet' });
    return dialog;
}

describe('over a window that locks the page', () => {
    // Radix sets `pointer-events: none` on body, which a dialog inherits even above everything.
    it('takes the pointer back', () => {
        const css = readFileSync(join(process.cwd(), 'styles.css'), 'utf8');
        const own = /\n\[data-mesub-dialog\] \{([^}]*)\}/.exec(css)?.[1];

        expect(own).toMatch(/pointer-events: auto;/);
    });

    it.each(['wheel', 'touchmove'])('keeps its own %s from the document', async (type) => {
        const dialog = await open();
        const refused = vi.fn();
        document.addEventListener(type, refused);
        within(dialog)
            .getByRole('button', { name: 'Continue with a wallet' })
            .dispatchEvent(new Event(type, { bubbles: true }));

        expect(refused).not.toHaveBeenCalled();
        document.removeEventListener(type, refused);
    });
});

describe('Escape, over a window of the page', () => {
    /** As Radix listens for it: on the document, before anything on the page. */
    const merchant = vi.fn();
    beforeEach(() => document.addEventListener('keydown', merchant, true));
    afterEach(() => {
        document.removeEventListener('keydown', merchant, true);
        merchant.mockClear();
    });

    it.each([
        ['on a control', (dialog: HTMLElement) => within(dialog).getAllByRole('button')[0]!],
        ['on none', () => document.body],
    ])('closes this one only, the focus %s', async (_, from) => {
        const dialog = await open();
        fireEvent.keyDown(from(dialog), { key: 'Escape' });

        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
        expect(merchant).not.toHaveBeenCalled();
        fireEvent.keyDown(document.body, { key: 'Escape' });
        expect(merchant).toHaveBeenCalledTimes(1);
    });

    it('is left to what the page opened over this one, and other keys too', async () => {
        const dialog = await open();
        const over = document.body.appendChild(document.createElement('input'));
        fireEvent.keyDown(over, { key: 'Escape' });
        fireEvent.keyDown(within(dialog).getAllByRole('button')[0]!, { key: 'Enter' });

        expect(merchant).toHaveBeenCalledTimes(2);
        expect(screen.getByRole('dialog')).toBeTruthy();
        over.remove();
    });
});

it('is closed before it goes, so the browser gives the focus back', async () => {
    const close = vi.spyOn(HTMLDialogElement.prototype, 'close');
    const dialog = await open();
    expect(close).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(close).toHaveBeenCalledTimes(1);
    close.mockRestore();
});
