import dotenv from "dotenv";
import mongoose from "mongoose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

dotenv.config({ path: ".env.local" });

import { connectDB } from "@/lib/mongodb";
import {
  buildEngineInput,
  executeParticipantDraw,
  resetAllEventDraws,
  revealParticipantDraw,
  startNewEdition,
} from "@/lib/draw-transaction";
import { EventModel } from "@/models/Event";
import { FamilyModel } from "@/models/Family";
import { ParticipantModel } from "@/models/Participant";
import { RestrictionRuleModel } from "@/models/RestrictionRule";

describe("Concorrência Transacional no MongoDB Atlas (Sorteios Simultâneos)", () => {
  let testEventId: mongoose.Types.ObjectId | null = null;
  const shareToken = `test-tx-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

  beforeAll(async () => {
    await connectDB();
  });

  afterAll(async () => {
    if (testEventId) {
      await Promise.all([
        RestrictionRuleModel.deleteMany({ eventId: testEventId }),
        ParticipantModel.deleteMany({ eventId: testEventId }),
        FamilyModel.deleteMany({ eventId: testEventId }),
        EventModel.deleteOne({ _id: testEventId }),
      ]);
    }
    await mongoose.disconnect();
  });

  it("serializa 6 sorteios disparados exatamente ao mesmo tempo respeitando regras e sem duplicatas", async () => {
    const event = await EventModel.create({
      name: "Teste Automatizado Transacional",
      shareToken,
      currentRound: "round2_draw",
      status: "active",
    });
    testEventId = event._id;

    const [fam1, fam2] = await FamilyModel.create([
      { eventId: event._id, name: "Família 1", color: "#2563eb" },
      { eventId: event._id, name: "Família 2", color: "#e11d48" },
    ]);

    const createdParticipants = await ParticipantModel.create([
      { eventId: event._id, familyId: fam1._id, name: "Tio João" },
      { eventId: event._id, familyId: fam1._id, name: "Tia Maria" },
      { eventId: event._id, familyId: fam1._id, name: "Prima Bia" },
      { eventId: event._id, familyId: fam2._id, name: "Pai" },
      { eventId: event._id, familyId: fam2._id, name: "Mãe" },
      { eventId: event._id, familyId: fam2._id, name: "Filho" },
    ]);

    const pai = createdParticipants.find((p) => p.name === "Pai")!;
    const mae = createdParticipants.find((p) => p.name === "Mãe")!;
    const filho = createdParticipants.find((p) => p.name === "Filho")!;

    await RestrictionRuleModel.create([
      {
        eventId: event._id,
        scope: "PARTICIPANT_TO_PARTICIPANT",
        sourceParticipantId: mae._id,
        targetParticipantId: pai._id,
        description: "Mãe não pode tirar Pai",
      },
      {
        eventId: event._id,
        scope: "PARTICIPANT_TO_PARTICIPANT",
        sourceParticipantId: filho._id,
        targetParticipantId: pai._id,
        description: "Filho não pode tirar Pai",
      },
    ]);

    // Dispara TODOS os 6 participantes sorteando simultaneamente!
    const concurrentResults = await Promise.all(
      createdParticipants.map((p, idx) =>
        executeParticipantDraw({
          shareToken,
          participantId: p._id.toString(),
          pin: `100${idx}`,
        })
      )
    );

    expect(concurrentResults).toHaveLength(6);

    // Garante que nenhuma pessoa foi tirada duas vezes
    const chosenIds = concurrentResults.map((r) => r.chosen.id);
    expect(new Set(chosenIds).size).toBe(6);

    // Garante que Mãe e Filho não tiraram o Pai
    const maeResult = concurrentResults.find(
      (r) => r.drawerId === mae._id.toString()
    )!;
    const filhoResult = concurrentResults.find(
      (r) => r.drawerId === filho._id.toString()
    )!;
    expect(maeResult.chosen.id).not.toBe(pai._id.toString());
    expect(filhoResult.chosen.id).not.toBe(pai._id.toString());

    // Garante que o evento finalizou com status "completed" e drawSequence >= 6
    const updatedEvent = await EventModel.findById(event._id).lean();
    expect(updatedEvent?.status).toBe("completed");
    expect(updatedEvent?.drawSequence).toBe(6);

    // Verifica revelação com PIN correto vs PIN incorreto
    const revealedOk = await revealParticipantDraw({
      shareToken,
      participantId: createdParticipants[0]._id.toString(),
      pin: "1000",
    });
    expect(revealedOk.chosen.id).toBe(concurrentResults[0].chosen.id);

    await expect(
      revealParticipantDraw({
        shareToken,
        participantId: createdParticipants[0]._id.toString(),
        pin: "9999",
      })
    ).rejects.toThrow(/PIN incorreto/i);
  });

  // Continua do estado deixado pelo teste anterior: 1ª edição concluída com os 6 integrantes
  it("abre uma nova edição guardando os pares e ninguém repete a mesma pessoa", async () => {
    const eventId = testEventId!;
    const load = () => ParticipantModel.find({ eventId }).lean();
    const pairsOf = (docs: Awaited<ReturnType<typeof load>>) =>
      new Map(
        docs.map((p) => [p._id.toString(), p.drawnParticipantId?.toString()])
      );

    await ParticipantModel.updateMany(
      { eventId },
      {
        $set: {
          giftHint: "Tamanho M",
          giftItems: [{ title: "Livro", price: 50, optionGroup: 1 }],
          giftsTotal: 50,
        },
      }
    );
    const firstPairs = pairsOf(await load());

    // Dois cliques simultâneos em "Nova edição": só um pode valer
    const clicks = await Promise.allSettled([
      startNewEdition(eventId.toString()),
      startNewEdition(eventId.toString()),
    ]);
    expect(clicks.filter((c) => c.status === "fulfilled")).toHaveLength(1);

    const event = await EventModel.findById(eventId).lean();
    expect(event).toMatchObject({
      edition: 2,
      status: "active",
      currentRound: "round1_gifts",
    });

    const cleared = await load();
    for (const p of cleared) {
      expect(p).toMatchObject({
        hasDrawn: false,
        drawnParticipantId: null,
        drawnByParticipantId: null,
        giftHint: "",
        giftItems: [],
        giftsTotal: 0,
        pinHash: null,
      });
      expect(p.pastDraws).toHaveLength(1);
      expect(p.pastDraws[0].edition).toBe(1);
      expect(p.pastDraws[0].participantId.toString()).toBe(
        firstPairs.get(p._id.toString())
      );
    }

    // Com sorteio incompleto, "Nova edição" é recusada sem alterar nada
    await EventModel.updateOne(
      { _id: eventId },
      { $set: { currentRound: "round2_draw" } }
    );
    const drawAs = (id: string) =>
      executeParticipantDraw({ shareToken, participantId: id, pin: "2222" });
    const ids = cleared.map((p) => p._id.toString());

    await drawAs(ids[0]);
    const beforeRefusal = await load();
    await expect(startNewEdition(eventId.toString())).rejects.toMatchObject({
      statusCode: 409,
    });
    expect(await load()).toEqual(beforeRefusal);
    expect((await EventModel.findById(eventId).lean())?.edition).toBe(2);

    // Reiniciar descarta o sorteio atual, mas preserva o histórico
    await resetAllEventDraws(eventId.toString());
    const afterReset = await load();
    expect(afterReset.every((p) => !p.hasDrawn && p.pastDraws.length === 1)).toBe(
      true
    );

    // Todos sorteiam de novo ao mesmo tempo (com PIN novo) e ninguém repete
    const rules = await RestrictionRuleModel.find({ eventId }).lean();
    expect(buildEngineInput(afterReset, rules)).toMatchObject({
      totalEditions: 1,
      relaxedEditions: 0,
    });
    const results = await Promise.all(ids.map(drawAs));
    expect(new Set(results.map((r) => r.chosen.id)).size).toBe(6);
    for (const r of results) {
      expect(r.chosen.id).not.toBe(firstPairs.get(r.drawerId));
    }
  });

  it("aceita integrantes e eventos gravados antes de existir histórico", async () => {
    const eventId = testEventId!;
    await ParticipantModel.collection.updateMany(
      { eventId },
      { $unset: { pastDraws: "" } }
    );
    await EventModel.collection.updateOne(
      { _id: eventId },
      { $unset: { edition: "" } }
    );

    const legacy = await ParticipantModel.find({ eventId }).lean();
    expect(legacy[0].pastDraws).toBeUndefined();
    expect(buildEngineInput(legacy, []).totalEditions).toBe(0);

    expect(await startNewEdition(eventId.toString())).toBe(2);
    const archived = await ParticipantModel.find({ eventId }).lean();
    expect(archived.every((p) => p.pastDraws.length === 1)).toBe(true);
  });
});
