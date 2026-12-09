/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { h } from '../../dom.js';
import { pauseCSSAnimationsWhenHidden } from '../../animationSync.js';
import { Codicon } from '../../../common/codicons.js';
import { IDisposable, combinedDisposable, toDisposable } from '../../../common/lifecycle.js';
import { ThemeIcon } from '../../../common/themables.js';
import './pixelSpinner.css';

/**
 * Names the pixel spinner where an icon is given rather than rendered, such as for the tab of an editor: an icon label
 * shows the spinner for it. Elsewhere it is the in-progress icon, standing still.
 */
export const pixelSpinnerIcon: ThemeIcon = ThemeIcon.modify(Codicon.sessionInProgress, 'spin');

export interface IPixelSpinnerOptions {
	/**
	 * Accessible label for the spinner. When provided, the spinner is given
	 * `role="status"` and `aria-label` so screen readers announce a busy state.
	 * When omitted (the default), the spinner is purely decorative and is marked
	 * `aria-hidden="true"` — appropriate when a surrounding element already
	 * conveys the busy state.
	 */
	readonly ariaLabel?: string;

	/**
	 * Visual variant of the spinner.
	 *  - `'grid'` (default) and `'ring'`: six dots in a 2×3 grid with a highlight that orbits them.
	 */
	readonly variant?: 'grid' | 'ring';
}

export interface IPixelSpinner extends IDisposable {
	readonly element: HTMLElement;
}

/**
 * Creates a small pixel-art style spinner. Color is driven by `currentColor`,
 * so consumers can control the visual color via the parent element's `color`
 * style or by setting `style.color` directly on the returned element.
 *
 * Respects `prefers-reduced-motion` by disabling the animation, except where an ancestor enables motion with
 * `monaco-enable-motion`.
 *
 * @param parent Optional parent to append the spinner to.
 * @param options Optional spinner configuration.
 * @returns The spinner and its root element.
 */
export function createPixelSpinner(parent?: HTMLElement, options?: IPixelSpinnerOptions): IPixelSpinner {
	const variant = options?.variant ?? 'grid';
	const rootClass = variant === 'ring' ? 'span.monaco-pixel-spinner.monaco-pixel-spinner-ring' : 'span.monaco-pixel-spinner';
	const root = h(rootClass).root;
	if (options?.ariaLabel) {
		root.setAttribute('role', 'status');
		root.setAttribute('aria-label', options.ariaLabel);
	} else {
		root.setAttribute('aria-hidden', 'true');
	}
	for (let i = 0; i < 6; i++) {
		root.appendChild(h('span.monaco-pixel-spinner-dot').root);
	}
	parent?.appendChild(root);
	const animationTracking = trackSpinner(root);
	return {
		element: root,
		dispose: () => animationTracking.dispose(),
	};
}

const PAUSED_CLASS = 'monaco-pixel-spinner-paused';
const STEP_INTERVAL = 250;
// Taken once, because a decoration that never ends must not occupy the virtual time of tests.
const { setInterval, clearInterval } = globalThis;
/** The dots of the 2×3 grid, clockwise. */
const DOT_ORDER = [0, 1, 3, 5, 4, 2];

function trackSpinner(root: HTMLElement): IDisposable {
	let timer: ReturnType<typeof setInterval> | undefined;
	const stop = () => {
		clearInterval(timer);
		timer = undefined;
	};
	const update = () => {
		// From the time, so that spinners run in phase.
		const step = Math.floor(Date.now() / STEP_INTERVAL);
		for (let i = 0; i < DOT_ORDER.length; i++) {
			const dot = root.children[DOT_ORDER[i]];
			dot?.classList.toggle('active', i === step % DOT_ORDER.length);
			dot?.classList.toggle('trailing', i === (step + DOT_ORDER.length - 1) % DOT_ORDER.length);
		}
	};
	const visibilityTracking = pauseCSSAnimationsWhenHidden(root, {
		pausedClass: PAUSED_CLASS,
		onDidChangeVisibility: visible => {
			stop();
			if (visible) {
				update();
				timer = setInterval(update, STEP_INTERVAL);
			}
		},
	});
	return combinedDisposable(visibilityTracking, toDisposable(stop));
}
