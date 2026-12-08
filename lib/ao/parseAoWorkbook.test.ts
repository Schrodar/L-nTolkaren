/**
 * Tester för AO-parserns islägesdetektering.
 *
 * Körs med Nodes inbyggda testkörare, som läser TypeScript direkt:
 *   npm test
 *
 * Bakgrund: i vinter-AO:n 2026–27 flyttade Waxholmsbolaget islägestexten
 * från rubrikcellen till raden under, och versaliserade den:
 *
 *   t.o.m. 2025–26        "2025-12-15 t.o.m. 2026-01-06 (Isperiod tabell 2 ...)"
 *   fr.o.m. 2026–27  rad n   "2026-12-13 t.o.m. 2027-01-06"
 *                    rad n+1 "ISPERIOD tabell 2 Stockholm / tabell 3 N. Lagnö"
 *
 * Filerna tolkades utan ett enda felmeddelande, men varje block blev "isfri"
 * utan explicit markering. Islägesväljaren försvann ur UI:t och ett fartyg
 * med skilda is- och isfria tider fick isfria tider mitt i isperioden.
 * Testerna nedan låser fast båda skrivsätten.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import * as XLSX from "xlsx";

import { parseAoWorkbook } from "./parseAoWorkbook.ts";
import { calcTidEnlKollAvtHours, effectiveAoMode, resolveAoDay } from "./resolveAoDay.ts";

type Rad = (string | number | null)[];

/** Rader som varje AO-blad inleds med, oavsett utgåva. */
function bladhuvud(): Rad[] {
  return [
    ["Bilaga till arbetsordning", "Däck", "Version 1: 2026-12-01"],
    ["samt ersatt tid enl. kollektivavtal (timschema)"],
    [],
    ["Fartyg :", "M/S", "Vaxö", "Reg.bet:", "SCFR", "Fartygsnr:", "539"],
    [],
    ["Gäller :", "2026-12-13 t.o.m. 2027-04-10"],
  ];
}

/** Ett veckoschema — tiderna spelar ingen roll för islägestestet. */
function veckoschema(): Rad[] {
  return [
    ["Dag", "Klockslag"],
    ["mån", "08:00", "16:00"],
    ["tis", "08:00", "16:00"],
    ["ons", "08:00", "16:00"],
    ["tor", "08:00", "16:00"],
    ["fre", "08:00", "16:00"],
    ["lör", "-", "-"],
    ["sön", "-", "-"],
  ];
}

/**
 * Blocken som faktiskt bär ett veckoschema. "Gäller :"-raden innehåller
 * också ett datumintervall och blir därför ett eget block utan veckodagar —
 * precis så ser de riktiga filerna ut, och det är inte det vi testar här.
 */
function schemablock<T extends { weeklySchedule: unknown[] }>(blad: {
  blocks: T[];
}): T[] {
  return blad.blocks.filter((b) => b.weeklySchedule.length > 0);
}

/** Bygger en arbetsbok av färdiga rader och kör den genom parsern. */
async function tolka(rader: Rad[]) {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rader), "Vaxö");
  const buf = XLSX.write(wb, { type: "array", bookType: "xlsx" });
  return parseAoWorkbook(new Uint8Array(buf));
}

test("isläge i rubrikcellen tolkas (skrivsättet t.o.m. 2025–26)", async () => {
  const [blad] = await tolka([
    ...bladhuvud(),
    [],
    ["2026-12-13 t.o.m. 2027-01-06 (Isperiod tabell 2 Stockholm)"],
    ...veckoschema(),
  ]);

  const block = schemablock(blad);
  assert.equal(block.length, 1);
  assert.equal(block[0].mode, "is");
  assert.equal(block[0].modeExplicit, true);
  // Ett ensamt isblock är ingen variant att välja mellan — se testerna
  // längre ned om hasIsVariant.
});

test("isläge på raden under rubriken tolkas (skrivsättet fr.o.m. 2026–27)", async () => {
  const [blad] = await tolka([
    ...bladhuvud(),
    [],
    ["2026-12-13 t.o.m. 2027-01-06 samt 2027-03-25 t.o.m. 2027-04-10"],
    ["ISPERIOD tabell 2 Stockholm / tabell 3 N. Lagnö / tabell 4 Ramsö"],
    ...veckoschema(),
  ]);

  const block = schemablock(blad);
  assert.equal(block.length, 1);
  assert.equal(block[0].mode, "is");
  assert.equal(block[0].modeExplicit, true);
});

test("ISFRI på raden under rubriken ger isfri, inte is", async () => {
  const [blad] = await tolka([
    ...bladhuvud(),
    [],
    ["2026-12-13 t.o.m. 2027-01-06"],
    ["ISFRI period tabell 2 Stockholm / tabell 3 N. Lagnö / tabell 4 Ramsö"],
    ...veckoschema(),
  ]);

  assert.equal(schemablock(blad)[0].mode, "isfri");
  assert.equal(schemablock(blad)[0].modeExplicit, true);
});

test("islägesraden påverkar inte blockets perioder", async () => {
  // Perioderna ska fortfarande bara läsas ur rubriken. Islägesraden nämner
  // inga datum här, men regeln gäller oavsett.
  const [blad] = await tolka([
    ...bladhuvud(),
    [],
    ["2026-12-13 t.o.m. 2027-01-06 samt 2027-03-25 t.o.m. 2027-04-10"],
    ["ISPERIOD tabell 2 Stockholm"],
    ...veckoschema(),
  ]);

  const block = schemablock(blad)[0];
  assert.equal(block.periodStart, "2026-12-13");
  assert.equal(block.periodEnd, "2027-01-06");
  assert.deepEqual(
    block.extraPeriods.map((p) => `${p.from}–${p.to}`),
    ["2027-03-25–2027-04-10"],
  );
});

test("två block med samma period men olika isläge hålls isär", async () => {
  // Det är precis så vinter-AO:n ser ut: samma fartyg och period, en tabell
  // för isperiod och en för isfri period. Missas isläget blir de två
  // likadana block som konkurrerar om samma dagar.
  const [blad] = await tolka([
    ...bladhuvud(),
    [],
    ["2026-12-13 t.o.m. 2027-01-06"],
    ["ISFRI period tabell 2 Stockholm"],
    ...veckoschema(),
    [],
    ["2026-12-13 t.o.m. 2027-01-06"],
    ["ISPERIOD tabell 2 Stockholm"],
    ...veckoschema(),
  ]);

  const block = schemablock(blad);
  assert.equal(block.length, 2);
  assert.deepEqual(
    block.map((b) => b.mode),
    ["isfri", "is"],
  );
  assert.equal(blad.hasIsVariant, true);
});

test("block utan islägestext är fortfarande isfri utan explicit markering", async () => {
  // Sommar-AO nämner inget isläge — då ska islägesväljaren hållas dold.
  const [blad] = await tolka([
    ...bladhuvud(),
    [],
    ["2026-06-15 t.o.m. 2026-08-18"],
    ...veckoschema(),
  ]);

  assert.equal(schemablock(blad)[0].mode, "isfri");
  assert.equal(schemablock(blad)[0].modeExplicit, false);
  assert.equal(blad.hasIsVariant, false);
});

test("en lös anteckning långt ned i blocket styr inte isläget", async () => {
  // "onsdagar isfri period fr om 7 jan" förekommer som not i 2025–26-filen.
  // Den ligger långt under rubriken och får inte göra om ett isperiod-block
  // till isfri — därför tittar parsern bara några rader framåt.
  const [blad] = await tolka([
    ...bladhuvud(),
    [],
    ["2026-12-13 t.o.m. 2027-01-06"],
    ["ISPERIOD tabell 2 Stockholm"],
    ...veckoschema(),
    ["onsdagar isfri period fr om 7 jan"],
  ]);

  assert.equal(schemablock(blad)[0].mode, "is");
});

// ── Båtar med bara en variant ─────────────────────────────────────────────

/**
 * Långt ifrån alla båtar har två scheman. En del har bara ett isfritt
 * (Väddö, Vaxö), andra bara ett isschema (Skarpö, Lusca). Islägesväljaren
 * ska då inte visas, och det enda schema som finns ska användas oavsett
 * vilket läge som är valt — annars ser båten ut att ligga stilla fast den
 * går. För Skarpö drabbade det isfri, alltså standardläget.
 */
test("båt med bara isfri-schema får ingen islägesväljare", async () => {
  const [blad] = await tolka([
    ...bladhuvud(),
    [],
    ["2026-12-13 t.o.m. 2027-04-10"],
    ["ISFRI period tabell 2 Stockholm"],
    ...veckoschema(),
  ]);

  assert.equal(blad.hasIsVariant, false);
  assert.equal(effectiveAoMode(blad, "isfri"), "isfri");
  // Väljs is ändå används det enda schema som finns.
  assert.equal(effectiveAoMode(blad, "is"), "isfri");
});

test("båt med bara is-schema används även i standardläget isfri", async () => {
  const [blad] = await tolka([
    ...bladhuvud(),
    [],
    ["2026-12-13 t.o.m. 2027-04-10"],
    ["ISPERIOD tabell 2 Stockholm"],
    ...veckoschema(),
  ]);

  assert.equal(blad.hasIsVariant, false);
  assert.equal(effectiveAoMode(blad, "isfri"), "is");
  assert.equal(effectiveAoMode(blad, "is"), "is");
});

test("båt med båda varianterna får väljare och respekterar valet", async () => {
  const [blad] = await tolka([
    ...bladhuvud(),
    [],
    ["2026-12-13 t.o.m. 2027-04-10"],
    ["ISFRI period tabell 2 Stockholm"],
    ...veckoschema(),
    [],
    ["2026-12-13 t.o.m. 2027-04-10"],
    ["ISPERIOD tabell 2 Stockholm"],
    ...veckoschema(),
  ]);

  assert.equal(blad.hasIsVariant, true);
  assert.equal(effectiveAoMode(blad, "isfri"), "isfri");
  assert.equal(effectiveAoMode(blad, "is"), "is");
});

test("block utan arbetstider räknas inte som en variant", async () => {
  // Ett isblock där alla dagar är streck är inget schema att välja.
  const streck: Rad[] = [
    ["Dag", "Klockslag"],
    ["mån", "-", "-"],
    ["tis", "-", "-"],
  ];
  const [blad] = await tolka([
    ...bladhuvud(),
    [],
    ["2026-12-13 t.o.m. 2027-04-10"],
    ["ISFRI period tabell 2 Stockholm"],
    ...veckoschema(),
    [],
    ["2026-12-13 t.o.m. 2027-04-10"],
    ["ISPERIOD tabell 2 Stockholm"],
    ...streck,
  ]);

  assert.equal(blad.hasIsVariant, false);
  assert.equal(effectiveAoMode(blad, "is"), "isfri");
});


// ── AO:ns egen avtalstid ──────────────────────────────────────────────────

/**
 * AO:n är överenskommelsen, så dess kolumn "Tid enl. koll.avt." gäller
 * framför vår egen uträkning. Det spelar roll när avtalet säger något annat
 * än klockan: Waxholm I har en betald rast ombord på tisdagar under
 * isperiod, så rasten står i rastkolumnen men ska inte dras av. Räknas
 * dagen ut för hand blir den 1,75 h för kort.
 *
 * Kolumnerna ligger på fasta avstånd från dagetiketten (se
 * parseTimesFromRow), och avtalstiden i kolumn 19 — som i de riktiga
 * filerna.
 */
const KOLL_KOL = 19;

function tomRad(): Rad {
  return new Array(20).fill(null);
}

function tabellrubrik(): Rad {
  const rad = tomRad();
  rad[0] = "Dag";
  rad[1] = "Klockslag";
  rad[KOLL_KOL] = "koll.avt.";
  return rad;
}

function dagrad(
  dag: string,
  start: string,
  slut: string,
  opts: { rast?: [string, string]; kollAvt?: number } = {},
): Rad {
  const rad = tomRad();
  rad[0] = dag;
  rad[1] = start;
  rad[2] = "-";
  rad[3] = slut;
  if (opts.rast) {
    rad[5] = opts.rast[0];
    rad[6] = "-";
    rad[7] = opts.rast[1];
  }
  if (opts.kollAvt != null) rad[KOLL_KOL] = opts.kollAvt;
  return rad;
}

/** Bygger ett blad med en enda veckodagsrad och tolkar det. */
async function bladMed(rad: Rad) {
  const [blad] = await tolka([
    ...bladhuvud(),
    [],
    ["2026-12-13 t.o.m. 2027-04-10"],
    tabellrubrik(),
    rad,
  ]);
  return blad;
}

const TISDAG = "2026-12-15";
const MANDAG = "2026-12-14";

test("avtalstiden läses ur AO:ns egen kolumn", async () => {
  const blad = await bladMed(dagrad("mån", "08:00", "16:00", { kollAvt: 8 }));
  const rad = schemablock(blad)[0].weeklySchedule[0];

  assert.equal(rad.workStart, "08:00");
  assert.equal(rad.workEnd, "16:00");
  assert.equal(rad.tidEnlKollAvt, 8);
});

test("betald rast dras inte av — AO:ns siffra vinner över klockan", async () => {
  // Så ser Waxholm I:s istisdag ut: rasten står i rastkolumnen, men AO:n
  // har ändå hela bruttotiden som avtalstid.
  const blad = await bladMed(
    dagrad("tis", "05:00", "20:25", {
      rast: ["12:15", "14:00"],
      kollAvt: 15.4167,
    }),
  );
  const rad = schemablock(blad)[0].weeklySchedule[0];
  assert.equal(rad.aoRastStart, "12:15");
  assert.equal(rad.aoRastEnd, "14:00");

  // 15,42 ur AO:n — inte 13,67 som klockan minus rasten ger.
  const dag = resolveAoDay(blad, "isfri", TISDAG);
  assert.ok(
    Math.abs((calcTidEnlKollAvtHours(dag) ?? 0) - 15.4167) < 0.01,
    `fick ${calcTidEnlKollAvtHours(dag)}`,
  );
});

test("rad utan avtalstid i AO:n räknas ut som förut", async () => {
  const blad = await bladMed(
    dagrad("mån", "08:00", "16:00", { rast: ["12:00", "12:30"] }),
  );
  assert.equal(schemablock(blad)[0].weeklySchedule[0].tidEnlKollAvt, null);

  // 08:00–16:00 minus en halvtimmes rast
  const dag = resolveAoDay(blad, "isfri", MANDAG);
  assert.ok(
    Math.abs((calcTidEnlKollAvtHours(dag) ?? 0) - 7.5) < 0.01,
    `fick ${calcTidEnlKollAvtHours(dag)}`,
  );
});

test("AO sparad före ändringen räknas ut som förut", async () => {
  // Blad i localStorage saknar fältet helt. Då gäller uträkningen, annars
  // skulle allas sparade AO:er tappa sina tider vid uppgraderingen.
  const blad = await bladMed(
    dagrad("mån", "08:00", "16:00", {
      rast: ["12:00", "12:30"],
      kollAvt: 99,
    }),
  );
  for (const blk of blad.blocks) {
    for (const r of blk.weeklySchedule) {
      delete (r as { tidEnlKollAvt?: number | null }).tidEnlKollAvt;
    }
  }

  const dag = resolveAoDay(blad, "isfri", MANDAG);
  assert.ok(
    Math.abs((calcTidEnlKollAvtHours(dag) ?? 0) - 7.5) < 0.01,
    `fick ${calcTidEnlKollAvtHours(dag)}`,
  );
});
