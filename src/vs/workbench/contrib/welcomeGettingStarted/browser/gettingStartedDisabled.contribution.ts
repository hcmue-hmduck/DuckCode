/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { CommandsRegistry } from '../../../../platform/commands/common/commands.js';

// The Welcome page and its walkthroughs are not part of this build. Extensions may still run
// this command to show their walkthrough, so keep it as a no-op instead of failing.
CommandsRegistry.registerCommand('workbench.action.openWalkthrough', () => { });
