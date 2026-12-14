import { ApiError, OperationNotAppliedError } from "../../http/errors.js";
import { invalidReference, TriageRequest, TriageResponse } from "../../http/schemas.js";
import { findOrgProperty } from "../../storage/properties.js";
import { triageToJson } from "../../storage/serialize.js";
import { insertTriage, roundConfidenceToHundredths } from "../../storage/triages.js";
import type { TriageInput, TriageResult } from "../../triage/types.js";
import { defineOperation, type Operation } from "../types.js";

export const triageOperations: Operation[] = [
  defineOperation({
    id: "triage.create",
    propertyScope: "gate",
    summary: "Triage free text from any channel",
    risk: "write",
    transactional: false,
    http: {
      method: "post",
      path: "/triage",
      tags: ["triage"],
      body: TriageRequest,
      description: "Triage result, persisted",
      errors: [401, 422, 503],
    },
    output: TriageResponse,
    handler: async (ctx, input) => {
      const orgId = ctx.actor.orgId;
      const context: TriageInput["context"] = { receivedAt: new Date() };
      let propertyId: string | null = null;
      if (input.propertyId) {
        const property = await findOrgProperty(ctx.db, orgId, input.propertyId);
        if (!property) {
          const err = invalidReference("propertyId", "property not found in this organization");
          throw new OperationNotAppliedError(422, err.code, err.message, err.details);
        }
        propertyId = property.id;
        context.propertyName = property.name;
        context.propertyNotes = property.notes;
        context.timezone = property.timezone;
      }
      const given = input.context ?? {};
      if (given.propertyName !== undefined) context.propertyName = given.propertyName;
      if (given.propertyNotes !== undefined) context.propertyNotes = given.propertyNotes;
      if (given.residentName !== undefined) context.residentName = given.residentName;
      if (given.unitLabel !== undefined) context.unitLabel = given.unitLabel;

      let result: TriageResult;
      try {
        result = await ctx.services.triage.run({
          orgId,
          propertyId,
          text: input.text,
          context,
          ...(ctx.actor.propertyIds === null ? {} : { allowedPropertyIds: ctx.actor.propertyIds }),
        });
      } catch (err) {
        ctx.log.error({ err, orgId, propertyId, requestId: ctx.requestId }, "triage run failed");
        ctx.services.metrics.triages.add(1, { outcome: "failed", urgency: "unknown" });
        throw new ApiError(503, "triage_failed", "triage did not complete; retry later");
      }

      const row = await insertTriage(ctx.db, orgId, {
        callId: null,
        propertyId,
        category: result.category,
        urgency: result.urgency,
        responsibility: result.responsibility,
        summary: result.summary,
        recommendedAction: result.recommendedAction,
        requiresVendor: result.requiresVendor,
        vendorTrade: result.vendorTrade,
        citations: result.citations,
        confidence: roundConfidenceToHundredths(result.confidence),
        model: result.model,
        raw: result.raw,
      });
      ctx.services.metrics.triages.add(1, { outcome: "completed", urgency: row.urgency });
      ctx.log.info(
        {
          orgId,
          propertyId,
          triageId: row.id,
          category: row.category,
          urgency: row.urgency,
          responsibility: row.responsibility,
        },
        "triage persisted",
      );
      return { triage: triageToJson(row) };
    },
  }),
];
