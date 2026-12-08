/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Event } from '../../../../../../base/common/event.js';
import { EditSuggestionId } from '../../../../../../editor/common/textModelEditSource.js';
import { IAiEditTelemetryService } from './aiEditTelemetryService.js';

/**
 * Hands out suggestion ids, which chat editing needs, without reporting any telemetry.
 */
export class NullAiEditTelemetryService implements IAiEditTelemetryService {
	declare readonly _serviceBrand: undefined;

	readonly onDidReportDocumentAuthorship = Event.None;

	createSuggestionId(): EditSuggestionId {
		return EditSuggestionId.newId();
	}

	handleCodeAccepted(): void { }

	handleCodeRejected(): void { }

	reportDocumentAuthorship(): void { }
}
