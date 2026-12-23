/**
 * v2.0.0 (B0.1, живой тест v1.8.1): смена профиля и профили/устройства семьи.
 *  - switchCurrentMember пишет Device в sync_outbox (раньше putOne молча
 *    терял смену владельца для второго телефона);
 *  - QR-join не выбирает молча локального «Я» (initialJoinMemberChoice +
 *    joinNameHint);
 *  - переименование участника/устройства уходит в sync (outbox);
 *  - удаление дубля «Я»: tombstone + защиты (текущий/последний/с устройством).
 */
import { describe, expect, it, beforeEach } from "vitest";
import "fake-indexeddb/auto";
import { deleteDatabase, ensureMigrated, getAll, loadLocalSettings, openDb, STORE } from "@/db/db";
import { setDb, setRepoContext } from "@/db/repo";

// Минимальная заглушка window для событий (vitest environment: node).
if (typeof (globalThis as { window?: unknown }).window === "undefined") {
  (globalThis as { window?: unknown }).window = {
    dispatchEvent: () => true,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  };
}

import {
  deleteMember,
  listDevices,
  listMembers,
  saveDevice,
  saveMember,
} from "@/db/repo";
import { switchCurrentMember } from "@/domain/sync/controller";
import { initialJoinMemberChoice, joinNameHint } from "@/domain/sync/service";

beforeEach(async () => {
  await deleteDatabase();
  const db = await openDb();
  setDb(db);
  await ensureMigrated(db, { platform: "web" });
  setRepoContext({ deviceId: "dev-1", authorId: "member-1", baseCurrency: "RUB" });
});

describe("B0.1 — switchCurrentMember пишет Device в sync_outbox", () => {
  it("смена владельца устройства синхронизируется (outbox: devices)", async () => {
    const { saveMember: sm } = await import("@/db/repo");
    const wife = await sm({ name: "Жена", color: "#F59E0B", avatarInitial: "Ж" });
    const husband = await sm({ name: "Муж", color: "#0EA5E9", avatarInitial: "М" });
    await saveDevice({ id: "dev-1", memberId: husband.id, label: "Pixel 8", platform: "android" });

    await switchCurrentMember(globalThis.__kaznacheiDb!, wife.id, "dev-1");

    const local = await loadLocalSettings(globalThis.__kaznacheiDb!);
    expect(local.currentMemberId).toBe(wife.id);
    const { listDevices: ld } = await import("@/db/repo");
    const devices = await ld();
    const own = devices.find((d) => d.id === "dev-1");
    expect(own?.memberId).toBe(wife.id);

    const outbox = await getAll<{ entityType: string; entityId: string }>(globalThis.__kaznacheiDb!, STORE.syncOutbox);
    const deviceEntry = outbox.find((e) => e.entityType === STORE.devices && e.entityId === "dev-1");
    expect(deviceEntry).toBeDefined();
  });

  it("несуществующий deviceId не падает и меняет currentMemberId", async () => {
    const { saveMember: sm } = await import("@/db/repo");
    const wife = await sm({ name: "Жена", color: "#F59E0B", avatarInitial: "Ж" });
    await switchCurrentMember(globalThis.__kaznacheiDb!, wife.id, "ghost-device");
    const local = await loadLocalSettings(globalThis.__kaznacheiDb!);
    expect(local.currentMemberId).toBe(wife.id);
  });
});

describe("B0.1 — QR-join не выбирает дубль «Я» молча", () => {
  it("локальный «Я» не выбирается автоматически, если в семье есть другие участники", () => {
    const family = [{ id: "m-h", name: "Муж" }];
    const choice = initialJoinMemberChoice(family, { id: "m-ya", name: "Я" });
    expect(choice.selectedId).toBe("__new__");
    expect(choice.hint).not.toBeNull();
  });

  it("осмысленное имя локального участника выбирается сразу", () => {
    const family = [{ id: "m-h", name: "Муж" }, { id: "m-w", name: "Жена" }];
    const choice = initialJoinMemberChoice(family, { id: "m-h", name: "Муж" });
    expect(choice.selectedId).toBe("m-h");
  });

  it("локальный «Я» на пустой семье — без подсказки", () => {
    const choice = initialJoinMemberChoice([], { id: "m-ya", name: "Я" });
    expect(choice.selectedId).toBe("__new__");
    expect(choice.hint).toBeNull();
  });

  it("joinNameHint: пустое имя / дубли (включая «Я» и «я» с ё) подсвечиваются", () => {
    expect(joinNameHint([{ id: "a", name: "Муж" }], "__new__", "")).not.toBeNull();
    expect(joinNameHint([{ id: "a", name: "Муж" }], "__new__", "Муж")).not.toBeNull();
    expect(joinNameHint([{ id: "a", name: "Муж" }], "__new__", "Жена")).toBeNull();
    expect(joinNameHint([{ id: "a", name: "Я" }, { id: "b", name: "я" }], "a", "")).not.toBeNull();
    expect(joinNameHint([{ id: "a", name: "Ёж" }, { id: "b", name: "Еж" }], "a", "")).not.toBeNull();
  });
});

describe("B0.1 — переименование и удаление участников/устройств", () => {
  it("переименование устройства и участника уходит в sync_outbox", async () => {
    const member = await saveMember({ id: "m1", name: "Я", color: "#2E7D32", avatarInitial: "Я" });
    await saveDevice({ id: "dev-1", memberId: member.id, label: "Телефон", platform: "android" });

    await saveMember({ id: member.id, name: "Муж", color: "#0EA5E9", avatarInitial: "М" });
    await saveDevice({ id: "dev-1", label: "Pixel 8 (Муж)" });

    const members = await listMembers();
    const devices = await listDevices();
    expect(members.find((m) => m.id === member.id)?.name).toBe("Муж");
    expect(devices.find((d) => d.id === "dev-1")?.label).toBe("Pixel 8 (Муж)");

    const outbox = await getAll<{ entityType: string; entityId: string }>(globalThis.__kaznacheiDb!, STORE.syncOutbox);
    expect(outbox.some((e) => e.entityType === STORE.members && e.entityId === member.id)).toBe(true);
    expect(outbox.some((e) => e.entityType === STORE.devices && e.entityId === "dev-1")).toBe(true);
  });

  it("удаление дубля «Я» без активных устройств — tombstone в outbox", async () => {
    const m1 = await saveMember({ id: "m-keep", name: "Муж", color: "#0EA5E9", avatarInitial: "М" });
    const m2 = await saveMember({ id: "m-ya2", name: "Я", color: "#EF4444", avatarInitial: "Я" });
    // Контекст — текущий профиль m-keep (не удаляемый).
    setRepoContext({ deviceId: "dev-1", authorId: m1.id, baseCurrency: "RUB" });

    await deleteMember(m2.id);

    const members = await listMembers();
    expect(members.find((m) => m.id === m2.id)).toBeUndefined();
    const all = await getAll<{ id: string; deletedAt: string | null }>(globalThis.__kaznacheiDb!, STORE.members);
    expect(all.find((m) => m.id === m2.id)?.deletedAt).not.toBeNull();
    const outbox = await getAll<{ entityType: string; entityId: string }>(globalThis.__kaznacheiDb!, STORE.syncOutbox);
    expect(outbox.some((e) => e.entityType === STORE.members && e.entityId === m2.id)).toBe(true);
  });

  it("нельзя удалить свой текущий профиль", async () => {
    const m1 = await saveMember({ id: "m-cur", name: "Муж", color: "#0EA5E9", avatarInitial: "М" });
    await saveMember({ id: "m-other", name: "Жена", color: "#F59E0B", avatarInitial: "Ж" });
    setRepoContext({ deviceId: "dev-1", authorId: m1.id, baseCurrency: "RUB" });
    await expect(deleteMember(m1.id)).rejects.toThrow(/текущий профиль/);
  });

  it("нельзя удалить последнего активного участника", async () => {
    const { listDevices, listMembers, revokeDevice } = await import("@/db/repo");
    const m1 = await saveMember({ id: "m-only", name: "Муж", color: "#0EA5E9", avatarInitial: "М" });
    setRepoContext({ deviceId: "dev-1", authorId: "nobody-else", baseCurrency: "RUB" });
    // Миграционный участник (freshSeed «Я» + его устройство) убирается:
    // отзываем устройство, затем tombstone профиля.
    for (const d of await listDevices()) {
      if (!d.isRevoked && d.id !== "dev-1") await revokeDevice(d.id);
    }
    for (const o of (await listMembers()).filter((m) => m.id !== m1.id)) {
      await deleteMember(o.id);
    }
    await expect(deleteMember(m1.id)).rejects.toThrow(/последнего участника/);
  });

  it("нельзя удалить участника с активным устройством", async () => {
    const m1 = await saveMember({ id: "m-a", name: "Муж", color: "#0EA5E9", avatarInitial: "М" });
    const m2 = await saveMember({ id: "m-b", name: "Жена", color: "#F59E0B", avatarInitial: "Ж" });
    setRepoContext({ deviceId: "dev-1", authorId: m1.id, baseCurrency: "RUB" });
    await saveDevice({ id: "dev-wife", memberId: m2.id, label: "Телефон жены", platform: "android" });
    await expect(deleteMember(m2.id)).rejects.toThrow(/активное устройство/);
    // После отзыва устройства удаление проходит.
    const { revokeDevice } = await import("@/db/repo");
    await revokeDevice("dev-wife");
    await deleteMember(m2.id);
    const members = await listMembers();
    expect(members.find((m) => m.id === m2.id)).toBeUndefined();
  });
});
