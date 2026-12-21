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

it('is closed before it goes, so the browser gives the focus back', async () => {
    const close = vi.spyOn(HTMLDialogElement.prototype, 'close');
    const dialog = await open();
    expect(close).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(close).toHaveBeenCalledTimes(1);
    close.mockRestore();
});
