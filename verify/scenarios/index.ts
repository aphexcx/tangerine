import type { Scenario } from "../lib/scenario.js";
import { UPGRADE_BASELINE } from "../lib/upgrade.js";
import { apiDocuments } from "./api-documents.js";
import { apiEvents } from "./api-events.js";
import { apiLeads } from "./api-leads.js";
import { apiLines } from "./api-lines.js";
import { apiListing } from "./api-listing.js";
import { apiNotifications } from "./api-notifications.js";
import { apiNumbers } from "./api-numbers.js";
import { apiOrganization } from "./api-organization.js";
import { apiPmsCurrent } from "./api-pms-current.js";
import { apiPmsLifecycle } from "./api-pms-lifecycle.js";
import { apiProperty } from "./api-property.js";
import { apiPropertyFacts } from "./api-property-facts.js";
import { apiReports } from "./api-reports.js";
import { apiResident } from "./api-resident.js";
import { apiResidentImport } from "./api-resident-import.js";
import { apiTourBooking } from "./api-tour-booking.js";
import { apiTourCalendar } from "./api-tour-calendar.js";
import { apiTriage } from "./api-triage.js";
import { apiUnit } from "./api-unit.js";
import { apiWebhooks } from "./api-webhooks.js";
import { apiWorkOrders } from "./api-work-orders.js";
import { apikeyManagedControlPlane } from "./apikey-managed-control-plane.js";
import { apikeyPropertyScope } from "./apikey-property-scope.js";
import { cliApiKeyLifecycle } from "./cli-apikey-lifecycle.js";
import { cliBackup } from "./cli-backup.js";
import { cliDoctor } from "./cli-doctor.js";
import { cliOrganization } from "./cli-organization.js";
import { cliSchema } from "./cli-schema.js";
import { httpBodyLimits } from "./http-body-limits.js";
import { lifecycleRestoreDrill } from "./lifecycle-restore-drill.js";
import { lifecycleRollback } from "./lifecycle-rollback.js";
import { lifecycleS3Restore } from "./lifecycle-s3-restore.js";
import { lifecycleUpgrade } from "./lifecycle-upgrade.js";
import { notificationEmail } from "./notification-email.js";
import { operationAudit } from "./operation-audit.js";
import { otlpOperation } from "./otlp-operation.js";
import { pmsKeyConfig } from "./pms-key-config.js";
import { smsConversation } from "./sms-conversation.js";
import { voiceAnswerHedge } from "./voice-answer-hedge.js";
import { voiceAvailability } from "./voice-availability.js";
import { voiceCallReconciliation } from "./voice-call-reconciliation.js";
import { voiceCustomTransfer } from "./voice-custom-transfer.js";
import { voiceDocumentAnswers } from "./voice-document-answers.js";
import { voiceEmergencyLifeSafety } from "./voice-emergency-life-safety.js";
import { voiceEmergencyProperty } from "./voice-emergency-property.js";
import { voiceEmergencyStatedIdentity } from "./voice-emergency-stated-identity.js";
import { voiceEmergencyTransfer } from "./voice-emergency-transfer.js";
import { voiceLeasingInquiry } from "./voice-leasing-inquiry.js";
import { voiceLegacyMaintenance } from "./voice-legacy-maintenance.js";
import { voiceListingPrice } from "./voice-listing-price.js";
import { voiceOfficeMessage } from "./voice-office-message.js";
import { voiceOwnUnitAtSelection } from "./voice-own-unit-at-selection.js";
import { voiceReportRepair } from "./voice-report-repair.js";
import { voiceRequestStatus } from "./voice-request-status.js";
import { voiceSharedNumberLeads } from "./voice-shared-number-leads.js";
import { voiceStatedIdentityLeasing } from "./voice-stated-identity-leasing.js";
import { voiceStatedIdentityRepair } from "./voice-stated-identity-repair.js";
import { voiceStraySounds } from "./voice-stray-sounds.js";
import { voiceTimeNotUnit } from "./voice-time-not-unit.js";
import { voiceTours } from "./voice-tours.js";
import { webChatConversation } from "./web-chat-conversation.js";

export const RELEASE_SCENARIOS: readonly Scenario[] = [lifecycleUpgrade, lifecycleRollback];

export const SCENARIOS: readonly Scenario[] = [
  operationAudit,
  otlpOperation,
  pmsKeyConfig,
  voiceReportRepair,
  voiceRequestStatus,
  voiceEmergencyProperty,
  voiceEmergencyLifeSafety,
  voiceEmergencyTransfer,
  voiceEmergencyStatedIdentity,
  voiceStatedIdentityRepair,
  voiceOwnUnitAtSelection,
  voiceTimeNotUnit,
  voiceStatedIdentityLeasing,
  voiceDocumentAnswers,
  voiceLeasingInquiry,
  voiceSharedNumberLeads,
  voiceStraySounds,
  voiceAvailability,
  voiceListingPrice,
  voiceTours,
  voiceOfficeMessage,
  voiceLegacyMaintenance,
  voiceCallReconciliation,
  voiceAnswerHedge,
  smsConversation,
  webChatConversation,
  ...(UPGRADE_BASELINE ? RELEASE_SCENARIOS : []),
  lifecycleRestoreDrill,
  lifecycleS3Restore,
  voiceCustomTransfer,
  apiOrganization,
  apiProperty,
  apiUnit,
  apiWebhooks,
  apiResident,
  apiReports,
  apiNumbers,
  apiListing,
  apiPropertyFacts,
  apiTourBooking,
  apiTourCalendar,
  apiTriage,
  apiResidentImport,
  apiDocuments,
  apiEvents,
  cliDoctor,
  cliSchema,
  cliApiKeyLifecycle,
  cliBackup,
  httpBodyLimits,
  apiLeads,
  apiLines,
  apiPmsCurrent,
  apiPmsLifecycle,
  apiNotifications,
  apiWorkOrders,
  apikeyPropertyScope,
  notificationEmail,
  cliOrganization,
  apikeyManagedControlPlane,
];
