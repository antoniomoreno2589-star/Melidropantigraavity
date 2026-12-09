import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

// One-off pass the owner asked for, over a test batch of 500 listings that
// Mercado Libre shows as paused with no reason (no sub_status, no Melidrop
// pause reason, ASIN and brand not blocklisted), kept in _reactivate_targets:
// the Actualizador's treatment, once. Amazon's winning offer gives the cost
// and where it ships from; the price is raised to the margin rules when below
// them (never lowered); stock is min(Amazon's, default_stock); the
// preparation time follows the offer's origin and is set while the listing is
// still paused; and the listing is reactivated only when Amazon has an offer.
// Everything else stays paused, with the reason in outcome. Vehicle parts are
// left paused, as the importer skips them: ML takes them down without
// compatibilities. _reactivate_ctl holds the lease and the caller's secret.
// Uses the stored Mercado Libre token only (its refresh token is single-use;
// refreshing here would sign the app out).

const OWNER = "cbf3debb-1e47-400b-bf3e-72e2817e748d";
const MELI_API = "https://api.mercadolibre.com";
const MARKETPLACE_USA = "ATVPDKIKX0DER";
const MARKETPLACE_MXN = "A1AM78C64UM0Y8";
const AMAZON_SELLER_USA = "A1G99GVHAT2WD8";
const AMAZON_SELLER_MXN = "AVDBXBAVVSXLQ";
const PAGE = 100;
const AMAZON_CALLS = 5;
const TIME_BUDGET_MS = 110_000;
const LEASE_MS = 4 * 60 * 1000;
const WORKERS = 5;
const MAX_TRIES = 3;
const EUROPE = new Set(["DE", "GB", "FR", "IT", "ES", "NL", "BE", "PL", "SE", "AT", "IE", "PT", "DK", "FI", "NO", "CH", "CZ", "GR", "HU", "RO"]);

const headers = { "Content-Type": "application/json" };

interface Offers { price: number | null; winningOfferPrice: number | null; shipsFrom: string | null; amazonStock: number | null }

async function getAmazonToken(creds: any): Promise<string> {
    const res = await fetch("https://api.amazon.com/auth/o2/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
            grant_type: "refresh_token",
            refresh_token: creds.refreshToken,
            client_id: creds.clientId,
            client_secret: creds.clientSecret,
        }).toString(),
    });
    if (!res.ok) throw new Error(`Amazon LWA error: ${await res.text()}`);
    return (await res.json()).access_token;
}

// The Actualizador's "Valores Fijos" winning offer: buy box → ships from
// MX, then US → Prime → FBA.
function pickWinningOffer(offers: any[]): any | null {
    if (!offers?.length) return null;
    let c = offers.filter(o => o.IsBuyBoxWinner);
    if (c.length === 0) c = offers;
    if (c.length === 1) return c[0];
    for (const country of ["MX", "US"]) {
        const inCountry = c.filter(o => o.ShipsFrom?.Country === country);
        if (inCountry.length > 0) { c = inCountry; break; }
    }
    if (c.length === 1) return c[0];
    const prime = c.filter(o => !!(o?.PrimeInformation?.IsNationalPrime ?? o?.PrimeInformation?.IsPrime));
    if (prime.length > 0) c = prime;
    if (c.length === 1) return c[0];
    const fba = c.filter(o => o.IsFulfilledByAmazon);
    if (fba.length > 0) c = fba;
    return c[0];
}

// Offer price plus its shipping.
function offerCost(o: any): number | null {
    const landed = o?.LandedPrice?.Amount ?? o?.BuyingPrice?.LandedPrice?.Amount;
    if (typeof landed === "number") return landed;
    const price = o?.ListingPrice?.Amount ?? o?.BuyingPrice?.ListingPrice?.Amount;
    return typeof price === "number" ? price + (o?.Shipping?.Amount ?? o?.BuyingPrice?.Shipping?.Amount ?? 0) : null;
}

let nextAmazonSlot = 0;
async function paceAmazon() {
    const now = Date.now();
    const slot = Math.max(now, nextAmazonSlot);
    nextAmazonSlot = slot + 10_500;
    if (slot > now) await new Promise(r => setTimeout(r, slot - now));
}

// 20 ASINs per call. An ASIN Amazon didn't answer for is left out;
// 404/400 means no offers on that marketplace. Once Amazon throttles a call,
// it and the rest go in `throttled` and wait for the next run.
async function fetchOffers(endpoint: string, token: string, asins: string[], marketplaceId: string, amazonSellerId: string, throttled: Set<string>): Promise<Record<string, Offers>> {
    const offers: Record<string, Offers> = {};
    for (let i = 0; i < asins.length; i += 20) {
        const chunk = asins.slice(i, i + 20);
        try {
            const call = async () => {
                await paceAmazon();
                return fetch(`${endpoint}/batches/products/pricing/v0/itemOffers`, {
                    method: "POST",
                    headers: { "x-amz-access-token": token, "Content-Type": "application/json" },
                    body: JSON.stringify({
                        requests: chunk.map(asin => ({ uri: `/products/pricing/v0/items/${asin}/offers`, method: "GET", MarketplaceId: marketplaceId, ItemCondition: "New" })),
                    }),
                });
            };
            let res = await call();
            if (res.status === 429) res = await call();
            if (res.status === 429) {
                for (const asin of asins.slice(i)) throttled.add(`${marketplaceId}:${asin}`);
                console.log(`[reactivate-pass] Amazon ${marketplaceId} throttled; ${asins.length - i} wait for the next run`);
                break;
            }
            if (!res.ok) {
                console.log(`[reactivate-pass] Amazon ${marketplaceId} HTTP ${res.status}: ${(await res.text().catch(() => "")).slice(0, 200)}`);
                continue;
            }
            const responses: any[] = (await res.json())?.responses ?? [];
            if (!responses.some(r => r?.status?.statusCode === 200)) continue;
            responses.forEach((resp: any, idx: number) => {
                const asin = resp?.request?.Asin ?? resp?.body?.payload?.ASIN ?? chunk[idx];
                const status = resp?.status?.statusCode ?? 0;
                if (!asin) return;
                if (status === 404 || status === 400) {
                    offers[asin] = { price: null, winningOfferPrice: null, shipsFrom: null, amazonStock: 0 };
                    return;
                }
                const payload = resp?.body?.payload;
                if (status !== 200 || !payload) return;
                const all: any[] = payload.Offers ?? [];
                const lowestNew = payload.Summary?.LowestPrices?.find((p: any) => p.condition === "new" && p.fulfillmentChannel === "Amazon")
                    ?? payload.Summary?.LowestPrices?.[0];
                const amazonOff = all.find(o => o.SellerId === amazonSellerId);
                const winning = pickWinningOffer(all);
                offers[asin] = {
                    price: offerCost(lowestNew) ?? offerCost(amazonOff),
                    winningOfferPrice: offerCost(winning),
                    shipsFrom: winning?.ShipsFrom?.Country ?? null,
                    amazonStock: amazonOff?.QuantityOnHand ?? null,
                };
            });
        } catch (e) {
            console.error(`[reactivate-pass] Amazon ${marketplaceId} error:`, e);
        }
    }
    return offers;
}

// Retries ML's 429/5xx a couple of times.
async function meli(path: string, token: string, init: { method?: string; body?: unknown } = {}): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
        const res = await fetch(`${MELI_API}${path}`, {
            method: init.method ?? "GET",
            headers: { Authorization: `Bearer ${token}`, ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}) },
            ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
        });
        if ((res.status === 429 || res.status >= 500) && attempt < 2) {
            await res.body?.cancel();
            await new Promise(r => setTimeout(r, 1500 * (attempt + 1)));
            continue;
        }
        return res;
    }
}

function mlError(status: number, text: string): string {
    try {
        const p = JSON.parse(text);
        return `ML ${status}: ${p?.cause?.[0]?.message ?? p?.message ?? p?.error ?? text.slice(0, 200)}`;
    } catch {
        return `ML ${status}: ${text.slice(0, 200)}`;
    }
}

function lockedFields(text: string): string[] {
    try {
        const cause: any[] = JSON.parse(text)?.cause ?? [];
        return [...new Set(cause
            .filter((c: any) => c.code === "field_not_updatable" || /not_modifiable$/i.test(c.code ?? ""))
            .flatMap((c: any) => c.references ?? [])
            .map((r: string) => r.split(".")[0]))];
    } catch {
        return [];
    }
}

async function getItem(id: string, token: string): Promise<any | null> {
    try {
        const res = await meli(`/items/${id}?attributes=id,status,sub_status,price,available_quantity,sale_terms,category_id`, token);
        if (!res.ok) { await res.body?.cancel(); return null; }
        return await res.json();
    } catch {
        return null;
    }
}

// The seller's own (standard) price; null when ML doesn't answer.
async function fetchMeliStandardPrice(meliId: string, token: string): Promise<number | null> {
    try {
        const res = await meli(`/items/${meliId}/prices`, token);
        if (!res.ok) { await res.body?.cancel(); return null; }
        const standard = ((await res.json())?.prices ?? []).filter((p: any) => p?.type === "standard");
        const restrictions = (p: any): string[] => p?.conditions?.context_restrictions ?? [];
        const pick = standard.find((p: any) => restrictions(p).length === 0)
            ?? standard.find((p: any) => restrictions(p).includes("channel_marketplace"))
            ?? standard[0];
        return typeof pick?.amount === "number" ? pick.amount : null;
    } catch {
        return null;
    }
}

// Same test as meliService.vehiclePartsCategory; null when ML doesn't answer.
const categoryCache = new Map<string, Promise<boolean | null>>();
function isVehiclePart(categoryId: string, token: string): Promise<boolean | null> {
    if (!categoryCache.has(categoryId)) {
        categoryCache.set(categoryId, (async () => {
            try {
                const res = await meli(`/categories/${categoryId}`, token);
                if (!res.ok) { await res.body?.cancel(); return null; }
                const d = await res.json();
                const domain = String(d?.settings?.catalog_domain ?? "");
                const path: string[] = (d?.path_from_root ?? []).map((p: any) => String(p?.name ?? ""));
                return /^[A-Z]{3}-VEHICLE_/.test(domain)
                    || (path[0] === "Accesorios para Vehículos" && path.some(n => /^Refacciones/i.test(n)));
            } catch {
                return null;
            }
        })());
    }
    return categoryCache.get(categoryId)!;
}

// Same as amazon-ml-updater's calculateMxnPrice.
function calculateMxnPrice(cost: number, currency: string, exchangeRate: number, usaRules: any[], mxRules: any[]): number {
    const isMXN = currency?.toUpperCase() === "MXN";
    const defaultUsaRules = [{ min: 0, max: 20, margin: 200 }, { min: 21, max: 50, margin: 100 }, { min: 51, max: null, margin: 50 }];
    const defaultMxRules = [{ min: 0, max: 300, margin: 150 }, { min: 301, max: 600, margin: 130 }, { min: 601, max: null, margin: 80 }];
    const rules = isMXN ? (mxRules?.length ? mxRules : defaultMxRules) : (usaRules?.length ? usaRules : defaultUsaRules);
    const r = rules.find(rule => cost >= rule.min && (rule.max === null || cost <= rule.max)) ?? rules[rules.length - 1];
    return isMXN ? Math.ceil(cost * (1 + r.margin / 100)) : Math.ceil(cost * exchangeRate * (1 + r.margin / 100));
}

// Same as amazon-ml-updater's daysForShipsFromCountry.
function daysForShipsFromCountry(country: string | null, table: any): number | null {
    if (!country) return null;
    if (country === "MX") return table?.MX ?? 2;
    if (country === "US") return table?.US ?? 8;
    if (country === "CN") return table?.CN ?? 18;
    if (EUROPE.has(country)) return table?.EU ?? 23;
    return null;
}

function manufacturingDaysFrom(terms: any[]): number | null {
    const term = terms.find((t: any) => t.id === "MANUFACTURING_TIME");
    if (!term) return null;
    if (typeof term.value_struct?.number === "number") return term.value_struct.number;
    const n = parseInt(term.value_name ?? "", 10);
    return Number.isFinite(n) ? n : null;
}

// As amazon-ml-updater's syncManufacturingTime: the other sale terms are
// kept, and the saved value is checked. Returns the error, or null.
async function setManufacturingTime(meliId: string, terms: any[], days: number, token: string): Promise<string | null> {
    const keep = terms
        .filter((t: any) => t.id !== "MANUFACTURING_TIME" && (t.value_id || t.value_name))
        .map((t: any) => t.value_id ? { id: t.id, value_id: t.value_id } : { id: t.id, value_name: t.value_name });
    try {
        const res = await meli(`/items/${meliId}`, token, { method: "PUT", body: { sale_terms: [...keep, { id: "MANUFACTURING_TIME", value_name: `${days} días` }] } });
        const text = await res.text().catch(() => "");
        if (!res.ok) return mlError(res.status, text);
        try {
            const saved = JSON.parse(text);
            if (Array.isArray(saved?.sale_terms)) {
                const applied = manufacturingDaysFrom(saved.sale_terms);
                if (applied !== days) return `ML no guardó los días de preparación (quedó en ${applied ?? "vacío"})`;
            }
        } catch { /* not JSON */ }
        return null;
    } catch (e) {
        return `Error de red: ${e instanceof Error ? e.message : String(e)}`;
    }
}

async function pool<T>(items: T[], n: number, fn: (x: T) => Promise<void>) {
    let i = 0;
    await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
        while (i < items.length) {
            const x = items[i++];
            try { await fn(x); } catch (e) { console.error("[reactivate-pass]", e); }
        }
    }));
}

async function run(supabase: any): Promise<Record<string, unknown>> {
    const startedAt = Date.now();
    const { data: ctl } = await supabase.from("_reactivate_ctl")
        .update({ locked_until: new Date(startedAt + LEASE_MS).toISOString() })
        .eq("id", 1).is("finished_at", null).lt("locked_until", new Date(startedAt).toISOString())
        .select("runs").maybeSingle();
    if (!ctl) return { skipped: true, reason: "finished, or another run holds the lease" };
    const release = (patch: Record<string, unknown> = {}) => supabase.from("_reactivate_ctl")
        .update({ ...patch, runs: ctl.runs + 1, locked_until: new Date(0).toISOString() }).eq("id", 1);

    const counts: Record<string, number> = {};
    const finish = async (t: any, rec: Record<string, unknown>) => {
        counts[rec.outcome as string] = (counts[rec.outcome as string] ?? 0) + 1;
        await supabase.from("_reactivate_targets").update({ ...rec, processed_at: new Date().toISOString() }).eq("meli_id", t.meli_id);
    };
    const defer = async (t: any, reason: string) => {
        const tries = (t.tries ?? 0) + 1;
        if (tries >= MAX_TRIES) return finish(t, { outcome: reason, detail: "sin respuesta tras varios intentos; se queda pausada", tries });
        counts[`retry_${reason}`] = (counts[`retry_${reason}`] ?? 0) + 1;
        await supabase.from("_reactivate_targets").update({ tries }).eq("meli_id", t.meli_id);
    };

    try {
        const { data: conn } = await supabase.from("user_connections")
            .select("meli_credentials, amazon_credentials, exchange_rate, margin_rules")
            .eq("user_id", OWNER).maybeSingle();
        if (!conn?.meli_credentials?.token || !conn?.amazon_credentials?.refreshToken) throw new Error("missing Mercado Libre or Amazon credentials");
        const mlToken: string = conn.meli_credentials.token;
        if (Number(conn.meli_credentials.expiresAt ?? 0) < startedAt + 10 * 60_000) {
            await release();
            return { skipped: true, reason: "Mercado Libre token expires within 10 minutes; open Melidrop to renew it" };
        }
        const settings = (conn.margin_rules ?? {}) as any;
        const exchangeRate = Number(conn.exchange_rate ?? settings.exchange_rate ?? 18.5);
        const fixedMode = settings.update_mode === "fixed";
        const defaultStock = Number(settings.default_stock ?? 3);
        const prepDays = Number(settings.prep_days ?? settings.handling_time_mx ?? 3);

        const { data: targets, error } = await supabase.from("_reactivate_targets").select("*")
            .is("outcome", null).order("meli_id").limit(PAGE);
        if (error) throw new Error(error.message);
        if (!targets?.length) {
            await release({ finished_at: new Date().toISOString() });
            return { finished: true };
        }

        // Live state first: only listings still paused with no sub_status.
        const items = new Map<string, any | null>();
        await pool(targets, 10, async (t: any) => { items.set(t.meli_id, await getItem(t.meli_id, mlToken)); });
        const eligible: any[] = [];
        for (const t of targets) {
            const item = items.get(t.meli_id);
            if (!item) { await defer(t, "ml_unreadable"); continue; }
            const sub: string[] = Array.isArray(item.sub_status) ? item.sub_status : [];
            if (item.status !== "paused" || sub.length > 0) {
                await finish(t, { outcome: item.status === "active" ? "already_active" : "skipped_status", detail: `${item.status} ${JSON.stringify(sub)}` });
                continue;
            }
            eligible.push(t);
        }

        // A listing whose stored origin disagrees with its catalog row's is
        // looked up on both marketplaces (catalog first), as in price-pass.
        const candidates = (t: any): string[] => {
            const stored = t.currency === "MXN" ? "MXN" : "USD";
            const catalog = t.cat_currency ?? stored;
            return catalog === stored ? [stored] : [catalog, stored];
        };
        const batch: any[] = [];
        let usdCount = 0, mxnCount = 0;
        for (const t of eligible) {
            const c = candidates(t);
            const usd = usdCount + (c.includes("USD") ? 1 : 0);
            const mxn = mxnCount + (c.includes("MXN") ? 1 : 0);
            if (Math.ceil(usd / 20) + Math.ceil(mxn / 20) > AMAZON_CALLS) break;
            usdCount = usd;
            mxnCount = mxn;
            batch.push(t);
        }
        if (batch.length === 0) {
            await release();
            return { ...counts, processed: 0 };
        }

        const endpoint = ({
            na: "https://sellingpartnerapi-na.amazon.com",
            eu: "https://sellingpartnerapi-eu.amazon.com",
            fe: "https://sellingpartnerapi-fe.amazon.com",
        } as Record<string, string>)[String(conn.amazon_credentials.region ?? "na").toLowerCase()] ?? "https://sellingpartnerapi-na.amazon.com";
        const amazonToken = await getAmazonToken(conn.amazon_credentials);
        const throttled = new Set<string>();
        const [usdOffers, mxnOffers] = await Promise.all([
            fetchOffers(endpoint, amazonToken, batch.filter(t => candidates(t).includes("USD")).map(t => t.asin), MARKETPLACE_USA, AMAZON_SELLER_USA, throttled),
            fetchOffers(endpoint, amazonToken, batch.filter(t => candidates(t).includes("MXN")).map(t => t.asin), MARKETPLACE_MXN, AMAZON_SELLER_MXN, throttled),
        ]);
        const cut = batch.findIndex(t => candidates(t).some(c => throttled.has(`${c === "USD" ? MARKETPLACE_USA : MARKETPLACE_MXN}:${t.asin}`)));
        if (cut === 0) {
            await release();
            return { ...counts, skipped: true, reason: "Amazon throttled; retrying on the next run" };
        }
        if (cut > 0) batch.splice(cut);

        const processOne = async (t: any) => {
            const item = items.get(t.meli_id);
            const rec: Record<string, unknown> = {};
            let origin: string | null = null;
            let off: Offers | null = null;
            for (const c of candidates(t)) {
                const o = (c === "USD" ? usdOffers : mxnOffers)[t.asin];
                if (o === undefined) return defer(t, "amazon_unanswered");
                const v = fixedMode ? o.winningOfferPrice : o.price;
                if (typeof v === "number" && v > 0) { origin = c; off = o; break; }
            }
            if (!origin || !off) return finish(t, { outcome: "no_amazon_offer", detail: "Amazon no tiene oferta; se queda pausada" });
            const cost = (fixedMode ? off.winningOfferPrice : off.price) as number;
            Object.assign(rec, { origin, cost, ships_from: off.shipsFrom });
            if (off.amazonStock === 0) return finish(t, { ...rec, outcome: "no_stock", detail: "Amazon sin stock; se queda pausada" });

            if (typeof item.price !== "number") return defer(t, "ml_unreadable");
            const rulePrice = calculateMxnPrice(cost, origin, exchangeRate, settings.usa ?? [], settings.mx ?? []);
            let current: number = item.price;
            let newPrice: number | null = null;
            if (rulePrice > current) {
                // During a promotion item.price is the promotional price; the
                // seller's own price may already meet the rule.
                const standard = await fetchMeliStandardPrice(t.meli_id, mlToken);
                if (standard === null) return defer(t, "price_unknown");
                current = standard;
                if (rulePrice > standard) newPrice = rulePrice;
            }
            Object.assign(rec, { old_price: current, new_price: newPrice });

            const vehicle = item.category_id ? await isVehiclePart(item.category_id, mlToken) : false;
            if (vehicle === null) return defer(t, "category_unknown");
            if (vehicle) return finish(t, { ...rec, outcome: "vehicle_part", detail: "Refacción: ML exige vehículos compatibles; se queda pausada" });

            // Preparation time first, while the listing can't be bought.
            const isUsaImport = origin !== "MXN";
            const table = isUsaImport ? settings.fixed_delivery_days_usa : settings.fixed_delivery_days;
            const shipDays = daysForShipsFromCountry(off.shipsFrom, table)
                ?? (isUsaImport ? Number(table?.US ?? 8) : Number(settings.amazon_delivery_mx ?? 2));
            const targetDays = shipDays + prepDays;
            rec.mt_days = targetDays;
            const terms: any[] = Array.isArray(item.sale_terms) ? item.sale_terms : [];
            if (manufacturingDaysFrom(terms) !== targetDays) {
                const err = await setManufacturingTime(t.meli_id, terms, targetDays, mlToken);
                if (err) return finish(t, { ...rec, outcome: "mt_failed", detail: `${err}; se queda pausada` });
            }

            const qty = off.amazonStock !== null ? Math.min(off.amazonStock, defaultStock) : defaultStock;
            rec.qty = qty;
            let body: Record<string, unknown> = { status: "active", available_quantity: qty, ...(newPrice !== null ? { price: newPrice } : {}) };
            let res = await meli(`/items/${t.meli_id}`, mlToken, { method: "PUT", body });
            let text = await res.text().catch(() => "");
            if (!res.ok) {
                const locked = lockedFields(text);
                if (locked.includes("status")) return finish(t, { ...rec, outcome: "ml_blocked", detail: mlError(res.status, text) });
                // Never live below the rule.
                if (locked.includes("price") && newPrice !== null) return finish(t, { ...rec, outcome: "price_locked", detail: `${mlError(res.status, text)}; se queda pausada` });
                const strip = locked.filter(f => f in body);
                if (strip.length === 0) return finish(t, { ...rec, outcome: "activate_failed", detail: mlError(res.status, text) });
                body = { ...body };
                for (const f of strip) delete body[f];
                res = await meli(`/items/${t.meli_id}`, mlToken, { method: "PUT", body });
                text = await res.text().catch(() => "");
                if (!res.ok) return finish(t, { ...rec, outcome: "activate_failed", detail: mlError(res.status, text) });
                rec.detail = `ML no dejó cambiar: ${strip.join(", ")}`;
                if (strip.includes("available_quantity")) rec.qty = null;
            }
            let saved: any = null;
            try { saved = JSON.parse(text); } catch { /* not JSON */ }
            if (saved?.status !== "active") {
                return finish(t, { ...rec, outcome: "not_active", detail: `ML la dejó en ${saved?.status ?? "?"} ${JSON.stringify(saved?.sub_status ?? [])}` });
            }

            const now = new Date().toISOString();
            const upd: Record<string, unknown> = {
                status: "active", pause_reason: null, amazon_available: true, last_updated: now,
                price_mxn: newPrice ?? current, shipping_days: shipDays, shipping_days_updated_at: now,
            };
            if (rec.qty !== null) upd.stock_meli = qty;
            if (origin !== (t.currency === "MXN" ? "MXN" : "USD")) upd.currency = origin;
            await supabase.from("products").update(upd).eq("id", t.product_id);
            if (t.cat_currency && t.cat_currency !== origin) {
                await supabase.from("test_products").update({ currency: origin }).eq("user_id", OWNER).eq("meli_id", t.meli_id);
            }
            await finish(t, { ...rec, outcome: "reactivated" });
        };

        // Workers stop at the time budget; the rest is picked up next run.
        let next = 0;
        const worker = async () => {
            while (next < batch.length && (next < WORKERS || Date.now() - startedAt < TIME_BUDGET_MS)) {
                const t = batch[next++];
                try {
                    await processOne(t);
                } catch (e) {
                    console.error(`[reactivate-pass] ${t.meli_id}:`, e);
                    await defer(t, "error");
                }
            }
        };
        await Promise.all(Array.from({ length: WORKERS }, worker));
        await release();
        return { ...counts, processed: next };
    } catch (e) {
        await release();
        throw e;
    }
}

Deno.serve(async (req) => {
    let secret: string | null = null;
    try { secret = (await req.json())?.secret ?? null; } catch { /* no body */ }
    const supabase = createClient(Deno.env.get("SUPABASE_URL") ?? "", Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "");
    const { data: ctl } = await supabase.from("_reactivate_ctl").select("secret").eq("id", 1).maybeSingle();
    if (!secret || !ctl?.secret || secret !== ctl.secret) {
        return new Response(JSON.stringify({ success: false, error: "forbidden" }), { status: 403, headers });
    }
    try {
        return new Response(JSON.stringify({ success: true, ...(await run(supabase)) }), { headers });
    } catch (err: any) {
        console.error("reactivate-pass error:", err);
        return new Response(JSON.stringify({ success: false, error: err?.message ?? String(err) }), { status: 500, headers });
    }
});
