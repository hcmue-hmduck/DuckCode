/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Extensions, IConfigurationRegistry } from '../../platform/configuration/common/configurationRegistry.js';
import { Registry } from '../../platform/registry/common/platform.js';

const FONT_FAMILY = `'JetBrains Mono', Menlo, Monaco, Consolas, 'Courier New', monospace`;

// Where this build's defaults differ from those of VS Code
Registry.as<IConfigurationRegistry>(Extensions.Configuration).registerDefaultConfigurations([{
	overrides: {
		// The terminal uses the font of the editor
		'editor.fontFamily': FONT_FAMILY,
		'editor.fontSize': 20,
		'terminal.integrated.fontSize': 20,
		'chat.fontFamily': FONT_FAMILY,
		'chat.fontSize': 13,
		'chat.editor.fontFamily': FONT_FAMILY,
		'chat.editor.fontSize': 13,

		'editor.smoothScrolling': true,
		'editor.cursorSmoothCaretAnimation': 'on',
		'editor.minimap.enabled': false,
		'workbench.activityBar.location': 'top',
		'terminal.integrated.initialHint': false,

		// No work in the background that does not help with code
		'telemetry.telemetryLevel': 'off',
		'workbench.enableExperiments': false,
		'extensions.ignoreRecommendations': true,
	},
}]);
