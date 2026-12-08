import { api } from './api';
import { supabase } from './supabase';
import { mlProxyFetch } from './mlProxy';
import { publishBlocklist } from './publishBlocklist';
import { amazonService } from './amazonService';
import { aiImporterService } from './aiImporterService';
import { aiMayFill, amazonSummary, analyzeCauses, applyAiValues, asinOf, attributeFormDef, explainUnfixable, fillerAttributeIds, fitToWords, hasRepairableCauses, repairAttributes, replacePlaceholders } from './attributeRepair';
import { Product } from '../types';

// Map raw ML order statuses to the narrower set allowed by the DB CHECK
// constraint on orders.status: pending | paid | shipped | delivered | cancelled.
function mapMlStatus(o: any): 'pending' | 'paid' | 'shipped' | 'delivered' | 'cancelled' {
    if (o.status === 'cancelled') return 'cancelled';
    const ss = o.shipping?.status ?? '';
    if (ss === 'delivered') return 'delivered';
    if (['shipped', 'me2', 'in_transit', 'almost_there'].includes(ss)) return 'shipped';
    if (o.status === 'paid') return 'paid';
    return 'pending';
}

export interface MeliCredentials {
    appId: string;
    secret: string;
    token: string;
    refreshToken: string;
    nickname: string;
    id: number;
    expiresAt: number;
}

// Mercado Libre's OAuth host for a site. The Mi Perfil dropdown stores the
// domain suffix ("com.mx", "cl"); older versions stored just "mx" for México.
// Confirmed in code: URLs were built as "auth.mercadolibre.com." + site, so
// picking México in the dropdown produced auth.mercadolibre.com.com.mx.
export function meliAuthBaseUrl(site?: string | null): string {
    return `https://auth.mercadolibre.${!site || site === 'mx' ? 'com.mx' : site}`;
}

class MeliService {
    private baseUrl = 'https://api.mercadolibre.com';
    private statsCache: any = null;
    private lastStatsFetch: number = 0;
    // Category attribute schemas are stable for the life of the page, and a large
    // import batch keeps hitting the same handful of categories — this turns dozens
    // of identical /categories/{id}/attributes calls into one per distinct category.
    private categoryAttrsCache = new Map<string, any[]>();
    private amazonAttrsCache = new Map<string, Record<string, any[]>>();

    // Dashboard stats belong to whoever was signed in; App drops them when a
    // different user signs in without reloading the page.
    resetCaches() {
        this.statsCache = null;
        this.lastStatsFetch = 0;
    }

    public getCredentials(): MeliCredentials | null {
        const stored = localStorage.getItem('melidrop_meli_credentials');
        return stored ? JSON.parse(stored) : null;
    }

    async saveCredentials(creds: MeliCredentials) {
        localStorage.setItem('melidrop_meli_credentials', JSON.stringify(creds));

        const { data: { user } } = await supabase.auth.getUser();
        if (user) {
            await supabase.from('user_connections').upsert(
                { user_id: user.id, meli_credentials: creds, updated_at: new Date().toISOString() },
                { onConflict: 'user_id' }
            );
        }
    }

    public async syncFromSupabase(): Promise<boolean> {
        const { data: { user } } = await supabase.auth.getUser();
        if (!user) return false;

        const { data, error } = await supabase
            .from('user_connections')
            .select('meli_credentials')
            .eq('user_id', user.id)
            .maybeSingle();

        if (data?.meli_credentials) {
            localStorage.setItem('melidrop_meli_credentials', JSON.stringify(data.meli_credentials));
            return true;
        }
        return false;
    }

    async getValidToken(): Promise<string | null> {
        const creds = this.getCredentials();
        if (!creds) {
            console.warn("meliService: No credentials found in localStorage");
            const stored = localStorage.getItem('melidrop_meli_credentials');
            console.warn('[Melidrop] Checking localStorage for melidrop_meli_credentials:', {
                exists: !!stored,
                raw: stored ? stored.substring(0, 100) : null
            });
            return null;
        }

        // Debug: show token expiration status
        const expiresIn = creds.expiresAt - Date.now();
        console.log('[Melidrop] getValidToken: Current token status', {
            userId: creds.id,
            expiresIn: Math.round(expiresIn / 1000) + ' seconds',
            isExpired: expiresIn < 0,
            willExpireSoon: expiresIn < 300000 // 5 minutes
        });

        // Refresh if expiring soon (in less than 5 minutes)
        if (Date.now() + 300000 > creds.expiresAt) {
            console.log("meliService: Token expiring soon. Refreshing...");
            return this.refreshToken();
        }

        return creds.token;
    }

    async refreshToken(): Promise<string | null> {
        const creds = this.getCredentials();
        if (!creds) return null;

        try {
            const body = new URLSearchParams({
                grant_type: 'refresh_token',
                client_id: creds.appId,
                client_secret: creds.secret,
                refresh_token: creds.refreshToken
            });

            const response = await mlProxyFetch({
                url: `${this.baseUrl}/oauth/token`,
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Accept': 'application/json' },
                body: body.toString()
            });

            if (!response.ok) throw new Error('Failed to refresh token');

            const data = await response.json();
            const updatedCreds: MeliCredentials = {
                ...creds,
                token: data.access_token,
                refreshToken: data.refresh_token,
                expiresAt: Date.now() + (data.expires_in * 1000)
            };

            this.saveCredentials(updatedCreds);
            console.log("Meli Token refreshed successfully");
            return data.access_token;
        } catch (error) {
            console.error("Meli Token refresh error:", error);
            return null;
        }
    }

    async fetchWithAuth(
        endpoint: string,
        options: RequestInit = {},
        customToken?: string,
        multipart?: { fieldName: string; fileName: string; mimeType: string; base64: string }
    ) {
        const token = customToken || await this.getValidToken();
        if (!token) throw new Error("No valid MercadoLibre token found");

        const targetUrl = `${this.baseUrl}${endpoint}`;
        const bodyOrMultipart = multipart ? { multipart } : { body: options.body };

        // Debug logging
        console.log('[Melidrop] fetchWithAuth:', {
            endpoint,
            hasCustomToken: !!customToken,
            method: options.method || 'GET',
            tokenPrefix: token.substring(0, 10) + '...'
        });

        const response = await mlProxyFetch({
            url: targetUrl,
            method: options.method || 'GET',
            headers: {
                'Authorization': `Bearer ${token}`,
                ...(options.headers || {})
            },
            ...bodyOrMultipart
        });

        // Breve espera para no saturar el proxy
        await new Promise(r => setTimeout(r, 100));

        if (response.status === 401) {
            // If a customToken was provided it belongs to a different account (e.g. test user).
            // Refreshing the real user's token and retrying would publish to the wrong account.
            console.error('[Melidrop] Got 401 response:', { endpoint, hasCustomToken: !!customToken });
            if (customToken) {
                throw new Error('Token de usuario de prueba expirado. Reconecta el usuario en Configuración.');
            }

            console.warn("MeliService: Real account token expired (401), attempting to refresh...");
            const newToken = await this.refreshToken();
            if (!newToken) {
                throw new Error('Token expirado y no se pudo renovar automáticamente. Por favor, reconecta tu cuenta de MercadoLibre en Perfil.');
            }

            console.log('[Melidrop] Token refreshed successfully, retrying request...');
            return mlProxyFetch({
                url: targetUrl,
                method: options.method || 'GET',
                headers: {
                    'Authorization': `Bearer ${newToken}`,
                    ...(options.headers || {})
                },
                ...bodyOrMultipart
            });
        }
        if (response.status === 403) {
            const errBody = await response.clone().text();
            console.error(`MeliService: Forbidden 403 on ${endpoint}. Error: ${errBody}`);
        }

        return response;
    }

    // Mercado Pago's payment resource (api.mercadopago.com, not api.mercadolibre.com)
    // has the itemized charges_details ML's own Orders API omits — including
    // tax_withholding-isr / tax_withholding-iva, the exact ISR/IVA the seller's app shows.
    private async fetchMpPaymentTax(paymentId: number | string): Promise<number> {
        try {
            const token = await this.getValidToken();
            if (!token) return 0;
            const res = await mlProxyFetch({
                url: `https://api.mercadopago.com/v1/payments/${paymentId}`,
                method: 'GET',
                headers: { 'Authorization': `Bearer ${token}` },
            });
            if (!res.ok) return 0;
            const data = await res.json();
            const charges: any[] = data?.charges_details ?? [];
            return charges
                .filter(c => c?.type === 'tax')
                .reduce((s, c) => s + ((Number(c?.amounts?.original) || 0) - (Number(c?.amounts?.refunded) || 0)), 0);
        } catch {
            return 0;
        }
    }

    async getUserData() {
        const creds = this.getCredentials();
        if (!creds) return null;

        const response = await this.fetchWithAuth(`/users/${creds.id}`);
        const data = await response.json();
        return data;
    }

    async getBalance() {
        const creds = this.getCredentials();
        if (!creds) return null;

        try {
            console.log("MeliService: Fetching balance for user", creds.id);
            const response = await this.fetchWithAuth(`/users/${creds.id}/mercadopago_account/balance`);

            if (response.ok) {
                const raw = await response.json();
                console.log("MeliService: Balance raw response:", JSON.stringify(raw));
                // Normalize field names — API may return 'total' or 'total_amount'
                return {
                    total_amount: raw.total_amount ?? raw.total ?? raw.balance ?? null,
                    available_balance: raw.available_balance ?? raw.available ?? raw.available_amount ?? null,
                    unavailable_balance: raw.unavailable_balance ?? raw.unavailable ?? raw.blocked ?? null,
                };
            }

            // The balance endpoint is restricted to first-party apps (403 for ours).
            // Compute "a liquidar" from Mercado Pago's payment search instead — same
            // token, different host. Each approved payment carries money_release_status
            // and the exact net the seller will receive, so the pending-release sum is
            // exact. "Disponible" (withdrawable) is NOT derivable — ML exposes no
            // withdrawal data — so it stays null and the UI labels it as such.
            console.warn(`MeliService: Balance API blocked (${response.status}). Computing from MP payments...`);
            const token = await this.getValidToken();
            if (!token) return { total_amount: null, error: 'unavailable' };

            let pending = 0;
            let nextReleaseDate: string | null = null;
            let offset = 0;
            const limit = 50;
            // Release holds run ~1-2 months after approval; 90 days covers them.
            while (offset < 300) {
                const url = `https://api.mercadopago.com/v1/payments/search?status=approved&sort=date_approved&criteria=desc&range=date_approved&begin_date=NOW-90DAYS&end_date=NOW&limit=${limit}&offset=${offset}`;
                const res = await mlProxyFetch({ url, method: 'GET', headers: { 'Authorization': `Bearer ${token}` } });
                if (!res.ok) break;
                const data = await res.json();
                const results: any[] = data.results ?? [];
                for (const p of results) {
                    if (p?.money_release_status !== 'pending') continue;
                    const net = Number(p?.transaction_details?.net_received_amount)
                        || Number(p?.amounts?.collector?.net_received) || 0;
                    pending += net;
                    // Some pending payments have a past release date (held by a claim or
                    // reserve) — they still count as pending money, but only a FUTURE date
                    // is meaningful as "next release".
                    const rd = p?.money_release_date;
                    if (rd && new Date(rd).getTime() > Date.now() && (!nextReleaseDate || rd < nextReleaseDate)) {
                        nextReleaseDate = rd;
                    }
                }
                if (results.length < limit) break;
                offset += limit;
            }

            console.log(`MeliService: Computed pending release = ${pending.toFixed(2)}, next release: ${nextReleaseDate}`);
            return {
                total_amount: pending,
                available_balance: null,
                unavailable_balance: pending,
                next_release_date: nextReleaseDate,
                computed: true,
            };
        } catch (e: any) {
            console.error("MeliService: Exception in getBalance:", e.message || e);
            return { total_amount: null, error: 'exception' };
        }
    }

    async getUserItemIds(onProgress?: (current: number, total: number) => void): Promise<string[]> {
        const creds = this.getCredentials();
        if (!creds) return [];

        let allIds: string[] = [];
        const scanStatus = async (status?: string) => {
            let statusIds: string[] = [];
            let scrollId: string | undefined = undefined;
            const limit = 100;

            while (true) {
                try {
                    const url = `/users/${creds.id}/items/search?search_type=scan&limit=${limit}${status ? `&status=${status}` : ''}${scrollId ? `&scroll_id=${scrollId}` : ''}`;
                    const response = await this.fetchWithAuth(url);
                    const data = await response.json();

                    if (data.results && data.results.length > 0) {
                        statusIds = [...statusIds, ...data.results];
                        scrollId = data.scroll_id;
                        if (onProgress) onProgress(allIds.length + statusIds.length, 20000);
                        if (!data.scroll_id || data.results.length === 0) break;
                    } else {
                        break;
                    }
                } catch (err) {
                    break;
                }
            }
            return statusIds;
        };

        const genericIds = await scanStatus();
        allIds = [...new Set([...allIds, ...genericIds])];
        const reviewIds = await scanStatus('under_review');
        allIds = [...new Set([...allIds, ...reviewIds])];

        return allIds;
    }

    async getItemsDetails(itemIds: string[]): Promise<any[]> {
        if (itemIds.length === 0) return [];
        let allDetails: any[] = [];
        const chunkSize = 20;

        for (let i = 0; i < itemIds.length; i += chunkSize) {
            const chunk = itemIds.slice(i, i + chunkSize);
            try {
                const response = await this.fetchWithAuth(`/items?ids=${chunk.join(',')}`);
                const data = await response.json();
                const details = data.filter((res: any) => res.code === 200).map((res: any) => res.body);
                allDetails = [...allDetails, ...details];
            } catch (e) {
                console.error("meliService: Error fetching items details chunk", e);
            }
        }
        return allDetails;
    }

    async syncItemsToSupabase(onProgress?: (phase: string, current: number, total: number) => void): Promise<number> {
        try {
            const creds = this.getCredentials();
            if (!creds) {
                throw new Error('No estás autenticado con Mercado Libre. Por favor configura tus credenciales en Configuración.');
            }

            const itemIds = await this.getUserItemIds((current, total) => {
                if (onProgress) onProgress('searching', current, total);
            });
            console.log(`[Melidrop] Found ${itemIds.length} published items to sync`);
            const total = itemIds.length;

            if (itemIds.length === 0) {
                console.log(`[Melidrop] No items to sync, skipping`);
                return 0;
            }

            let syncedCount = 0;
            const chunkSize = 100;

            for (let i = 0; i < itemIds.length; i += chunkSize) {
                const chunkIds = itemIds.slice(i, i + chunkSize);
                console.log(`[Melidrop] Fetching details for chunk ${Math.floor(i / chunkSize) + 1}, ids: ${chunkIds.length}`);
                const items = await this.getItemsDetails(chunkIds);

                const productsToUpsert: any[] = items.map(item => {
                    // ML's item.status only ever comes back as one of these values (finer
                    // detail lives in sub_status). Confirmed live: this map used to only
                    // know 'active'/'paused' and silently collapsed every other real ML
                    // status — under_review, closed, inactive, etc. — into 'draft', which
                    // is wrong: a listing "en revisión" on ML showed up here as a draft
                    // that was never even published. The rest of the app (Publicaciones'
                    // filter tabs, status counts) already expects these exact values.
                    const statusMap: Record<string, string> = {
                        'active': 'active',
                        'paused': 'paused',
                        'under_review': 'under_review',
                        'not_yet_active': 'not_yet_active',
                        'payment_required': 'payment_required',
                        'closed': 'closed',
                        'inactive': 'inactive',
                    };

                    let skuAttr = item.attributes?.find((attr: any) => attr.id === 'SELLER_SKU');
                    if (!skuAttr && item.variations) {
                        for (const v of item.variations) {
                            skuAttr = v.attributes?.find((attr: any) => attr.id === 'SELLER_SKU');
                            if (skuAttr) break;
                        }
                    }
                    const sku = skuAttr?.value_name || item.seller_custom_field || item.id;

                    const brandAttr = item.attributes?.find((attr: any) => attr.id === 'BRAND' || attr.id === 'MARCA');
                    const brand = brandAttr?.value_name || null;

                    return {
                        title: item.title,
                        sku: sku,
                        meli_id: item.id,
                        price_mxn: item.price,
                        cost_usd: 0,
                        stock_meli: item.available_quantity,
                        stock_provider: 0,
                        status: statusMap[item.status] || 'draft',
                        image_url: item.thumbnail ? item.thumbnail.replace("-I.jpg", "-V.jpg") : undefined,
                        brand,
                    };
                });

                if (productsToUpsert.length > 0) {
                    console.log(`[Melidrop] Upserting ${productsToUpsert.length} products to Supabase`);
                    try {
                        await api.products.bulkUpsert(productsToUpsert);
                        syncedCount += productsToUpsert.length;
                        console.log(`[Melidrop] Upserted successfully, total synced: ${syncedCount}`);
                        if (onProgress) onProgress('syncing', syncedCount, total);
                    } catch (e) {
                        console.error("[Melidrop] Error in bulkUpsert:", e);
                        throw e;
                    }
                }
            }
            console.log(`[Melidrop] Sync completed: ${syncedCount} products synced`);
            return syncedCount;
        } catch (err: any) {
            console.error("[Melidrop] syncItemsToSupabase failed:", err);
            let errorMessage = 'Sync failed';
            if (err instanceof Error) {
                errorMessage = err.message;
            } else if (typeof err === 'string') {
                errorMessage = err;
            } else if (err?.message) {
                errorMessage = err.message;
            } else if (err?.error_message) {
                errorMessage = err.error_message;
            } else if (err?.description) {
                errorMessage = err.description;
            }
            throw new Error(errorMessage);
        }
    }

    async getOrders(limit = 20) {
        const creds = this.getCredentials();
        if (!creds) return [];
        try {
            const { data: { user } } = await supabase.auth.getUser();
            const supabaseUserId = user?.id;

            console.log(`meliService: Fetching orders for seller ${creds.id}`);
            const response = await this.fetchWithAuth(`/orders/search?seller=${creds.id}&limit=${limit}&sort=date_desc`);

            if (!response.ok) {
                if (response.status === 403) throw new Error('forbidden');
                throw new Error(`HTTP ${response.status}`);
            }

            const data = await response.json();
            const results = data.results || [];

            // Sync orders to Supabase for persistence and analytics
            if (results.length > 0) {
                // Fallback ASIN source when ML order payload omits seller_custom_field.
                const meliIdToAsin = await api.products.getMeliIdToAsinMap().catch(() => ({} as Record<string, string>));
                const ordersToSync = results.map((o: any) => {
                    const pmt = o.payments?.[0];
                    const totalAmt    = o.total_amount ?? 0;
                    // Refund from a return, mediation, or cancellation, whatever the cause.
                    const refundAmount = (o.payments ?? [])
                        .reduce((s: number, p: any) => s + (Number(p?.transaction_amount_refunded) || 0), 0);
                    // If refunded WITHOUT ever being delivered, the sale never really
                    // completed — no real commission/shipping was charged, no real cost.
                    const wasDelivered = Array.isArray(o.tags) && o.tags.includes('delivered');
                    const voidedBeforeDelivery = refundAmount > 0 && !wasDelivered;

                    let fee = 0, shipping = 0, netIncome = 0;
                    if (!voidedBeforeDelivery) {
                        // ML selling commission: order_items[].sale_fee is the reliable source.
                        const saleFeeSum = (o.order_items ?? [])
                            .reduce((s: number, it: any) => s + (Number(it?.sale_fee) || 0), 0);
                        const feeFromPmt = pmt?.marketplace_fee
                            ?? (Array.isArray(pmt?.fee_details)
                                ? pmt.fee_details.reduce((s: number, f: any) => s + (Number(f?.amount) || 0), 0)
                                : null);
                        fee = saleFeeSum > 0 ? saleFeeSum : (feeFromPmt ?? 0);
                        shipping = (pmt?.shipping_cost > 0 ? pmt.shipping_cost : null)
                            ?? (o.shipping?.base_cost > 0 ? o.shipping.base_cost : null)
                            ?? 0;
                        netIncome = totalAmt - fee - shipping - refundAmount;
                    }
                    const effectiveRefund = voidedBeforeDelivery ? 0 : refundAmount;
                    return {
                        id: o.id.toString(),
                        user_id: supabaseUserId,
                        product_title: o.order_items?.[0]?.item?.title || 'Producto',
                        buyer_name: o.buyer?.nickname || 'Comprador',
                        total:         totalAmt,
                        net_income:    netIncome,
                        ml_commission: fee,
                        shipping_cost: shipping,
                        refund_amount: effectiveRefund,
                        meli_item_id:  o.order_items?.[0]?.item?.id ?? null,
                        quantity: (o.order_items ?? [])
                            .filter((it: any) => !o.order_items?.[0]?.item?.id || it?.item?.id === o.order_items[0].item.id)
                            .reduce((sum: number, it: any) => sum + (it?.quantity ?? 0), 0) || 1,
                        status: mapMlStatus(o),
                        date: o.date_created ? o.date_created.split('T')[0] : null,
                        amazon_asin: o.order_items?.[0]?.item?.seller_custom_field
                            || o.order_items?.[0]?.item?.seller_sku
                            || (o.order_items?.[0]?.item?.id ? meliIdToAsin[String(o.order_items[0].item.id)] : '')
                            || '',
                        amazon_marketplace: 'MX'
                    };
                });

                try {
                    await api.orders.bulkUpsert(ordersToSync);
                } catch (e: any) {
                    console.warn("MeliService: Could not sync orders to Supabase:", e?.message, e);
                }
            }

            return results;
        } catch (e: any) {
            console.error('meliService: Error fetching orders:', e);
            if (e.message === 'forbidden') throw e;
            return [];
        }
    }

    // Paginated order fetch with optional date range (ISO strings with timezone).
    // ML Orders API filter params: order.date_created.from / order.date_created.to
    // An order's shipment as Mercado Libre has it now: status/substatus, the
    // latest time to dispatch it and, when ML holds the label back (buffered),
    // when it releases it. The deadline comes from /sla: ML deprecated
    // lead_time.estimated_handling_limit in May 2025 and calls it only an
    // estimate. null when ML doesn't answer.
    async getShipmentInfo(shipmentId: string): Promise<{
        status: string | null;
        substatus: string | null;
        deadline: string | null;
        labelAvailableAt: string | null;
    } | null> {
        try {
            const res = await this.fetchWithAuth(`/shipments/${shipmentId}`, { headers: { 'x-format-new': 'true' } });
            if (!res.ok) return null;
            const s = await res.json();
            let deadline: string | null = null;
            try {
                const sla = await this.fetchWithAuth(`/shipments/${shipmentId}/sla`, { headers: { 'x-format-new': 'true' } });
                if (sla.ok) deadline = (await sla.json())?.expected_date ?? null;
            } catch { /* falls back to the shipment's own estimate */ }
            return {
                status: s?.status ?? null,
                substatus: s?.substatus ?? null,
                deadline: deadline ?? s?.lead_time?.estimated_handling_limit?.date ?? null,
                labelAvailableAt: s?.lead_time?.buffering?.date ?? null,
            };
        } catch (e) {
            console.error(`[Melidrop] shipment ${shipmentId}:`, e);
            return null;
        }
    }

    // "Ya tengo el producto": ends the listing's stock-availability time
    // (MANUFACTURING_TIME) for this shipment, so ML releases its label now
    // instead of when that time runs out.
    async markShipmentReady(shipmentId: string): Promise<{ ok: boolean; error?: string }> {
        try {
            const res = await this.fetchWithAuth(`/shipments/${shipmentId}/process/ready_to_ship`, { method: 'POST' });
            if (res.ok) return { ok: true };
            const body = await res.text().catch(() => '');
            let message = body;
            try { const j = JSON.parse(body); message = j?.message ?? j?.error ?? body; } catch { /* not JSON */ }
            return { ok: false, error: `Mercado Libre respondió ${res.status}: ${String(message).slice(0, 200)}` };
        } catch (e: any) {
            return { ok: false, error: e?.message ?? String(e) };
        }
    }

    // Shipping labels as one PDF (ML's México size, 20 × 10 cm), up to 50
    // shipments per call. ML only gives them for ready_to_ship shipments whose
    // substatus is ready_to_print or printed.
    async getShipmentLabelsPdf(shipmentIds: string[]): Promise<Blob> {
        const res = await this.fetchWithAuth(
            `/shipment_labels?shipment_ids=${shipmentIds.join(',')}&response_type=pdf`,
            { headers: { Accept: 'application/pdf' } }
        );
        const type = res.headers.get('content-type') ?? '';
        if (!res.ok || /json|text/i.test(type)) {
            const body = await res.text().catch(() => '');
            let message = body;
            try { const j = JSON.parse(body); message = j?.message ?? j?.error ?? body; } catch { /* not JSON */ }
            throw new Error(`Mercado Libre no entregó la etiqueta (${res.status}): ${String(message).slice(0, 200)}`);
        }
        return res.blob();
    }

    async getOrdersFiltered(dateFrom?: string, dateTo?: string): Promise<any[]> {
        const creds = this.getCredentials();
        if (!creds) return [];
        try {
            let allOrders: any[] = [];
            let offset = 0;
            const limit = 50;

            while (allOrders.length < 300) {
                let url = `/orders/search?seller=${creds.id}&limit=${limit}&offset=${offset}&sort=date_desc`;
                if (dateFrom) url += `&order.date_created.from=${encodeURIComponent(dateFrom)}`;
                if (dateTo)   url += `&order.date_created.to=${encodeURIComponent(dateTo)}`;

                const res = await this.fetchWithAuth(url);
                if (!res.ok) break;

                const data = await res.json();
                const results: any[] = data.results || [];
                allOrders = [...allOrders, ...results];
                if (results.length < limit) break;
                offset += limit;
            }

            // orders/search omits marketplace_fee and shipping_cost from payments.
            // Fetch individual order detail (8 concurrent) to get complete fee data.
            const BATCH = 8;
            const enriched: any[] = [];
            for (let i = 0; i < allOrders.length; i += BATCH) {
                const slice = allOrders.slice(i, i + BATCH);
                const details = await Promise.all(
                    slice.map(async o => {
                        try {
                            const r = await this.fetchWithAuth(`/orders/${o.id}`);
                            return r.ok ? await r.json() : o;
                        } catch { return o; }
                    })
                );
                enriched.push(...details);
            }

            // For orders where shipping is still 0, ML bills it via the shipment record.
            const needsShipment = enriched.filter(o =>
                !(o.payments?.[0]?.shipping_cost > 0) &&
                !(o.shipping?.base_cost > 0) &&
                o.shipping?.id &&
                o.status !== 'cancelled'
            );
            if (needsShipment.length > 0) {
                const costMap: Record<string, number> = {};
                for (let i = 0; i < needsShipment.length; i += BATCH) {
                    const batch = needsShipment.slice(i, i + BATCH);
                    const results = await Promise.allSettled(
                        batch.map(async o => {
                            // /shipments/{id}/costs is the canonical seller-cost endpoint:
                            // senders[].cost is what ML actually charges the seller (net of
                            // discounts). Prefer it; fall back to the shipment record.
                            try {
                                const rc = await this.fetchWithAuth(`/shipments/${o.shipping.id}/costs`);
                                if (rc.ok) {
                                    const c = await rc.json();
                                    const sellerCost = Array.isArray(c?.senders)
                                        ? c.senders.reduce((s: number, x: any) => s + (Number(x?.cost) || 0), 0)
                                        : 0;
                                    if (sellerCost > 0) return { id: o.id, cost: sellerCost };
                                }
                            } catch { /* fall through to shipment record */ }
                            const r = await this.fetchWithAuth(`/shipments/${o.shipping.id}`);
                            if (!r.ok) return null;
                            const d = await r.json();
                            // shipping_option.list_cost is the actual seller charge;
                            // base_cost is gross before ML's internal adjustments
                            const cc = d.cost_components ?? {};
                            const netCost = Math.max(0,
                                (d.shipping_option?.list_cost ?? d.base_cost ?? 0)
                                - (cc.loyal_discount ?? 0)
                                - (cc.special_discount ?? 0)
                                - (cc.gap_discount ?? 0)
                                + (cc.compensation ?? 0)
                            );
                            return { id: o.id, cost: netCost };
                        })
                    );
                    for (const r of results) {
                        if (r.status === 'fulfilled' && r.value) costMap[r.value.id] = r.value.cost;
                    }
                }
                for (const o of enriched) {
                    if (costMap[o.id] != null) {
                        if (!o.shipping) o.shipping = {};
                        o.shipping.base_cost = costMap[o.id];
                    }
                }
            }

            // Return shipping ML charges the seller on a devolución. For a return
            // shipment the seller is the RECEIVER, so receiver.cost (when receiver == seller)
            // is what ML charged. Sum across every return leg of each return claim where
            // this seller is the respondent (the buyer returned the product to us).
            try {
                const sellerId = Number(creds.id);
                const returnClaims: any[] = [];
                for (const st of ['opened', 'closed']) {
                    let offset = 0;
                    while (offset < 500) {
                        const cr = await this.fetchWithAuth(`/post-purchase/v1/claims/search?type=returns&status=${st}&limit=50&offset=${offset}`);
                        if (!cr.ok) break;
                        const cd = await cr.json();
                        const data: any[] = cd?.data ?? [];
                        returnClaims.push(...data);
                        if (data.length < 50) break;
                        offset += 50;
                    }
                }
                const myClaims = returnClaims.filter((c: any) =>
                    (c?.players ?? []).some((p: any) => p.role === 'respondent' && Number(p.user_id) === sellerId));

                const returnCostByOrder: Record<string, number> = {};
                await Promise.all(myClaims.map(async (c: any) => {
                    try {
                        const rr = await this.fetchWithAuth(`/post-purchase/v2/claims/${c.id}/returns`);
                        if (!rr.ok) return;
                        const rd = await rr.json();
                        let cost = 0;
                        await Promise.all((rd?.shipments ?? []).map(async (s: any) => {
                            if (!s?.shipment_id) return;
                            const sc = await this.fetchWithAuth(`/shipments/${s.shipment_id}/costs`);
                            if (!sc.ok) return;
                            const scd = await sc.json();
                            if (Number(scd?.receiver?.user_id) === sellerId && Number(scd?.receiver?.cost) > 0) {
                                cost += Number(scd.receiver.cost);
                            }
                        }));
                        if (cost <= 0) return;
                        const ids = new Set<string>([String(c.resource_id)]);
                        for (const oo of (rd?.orders ?? [])) if (oo?.order_id) ids.add(String(oo.order_id));
                        for (const oid of ids) returnCostByOrder[oid] = Math.max(returnCostByOrder[oid] ?? 0, cost);
                    } catch { /* skip this claim */ }
                }));

                for (const o of enriched) {
                    const cost = returnCostByOrder[String(o.id)]
                        ?? (o.pack_id ? returnCostByOrder[String(o.pack_id)] : undefined);
                    if (cost != null && cost > 0) { o._returnShippingCost = cost; o._hasReturn = true; }
                }
            } catch { /* claims not accessible — returns handled manually */ }

            // ISR/IVA withholding: the ML Orders API never exposes this (payments[].taxes_amount
            // is always 0), but Mercado Pago's own payment resource has the itemized
            // charges_details the seller's app shows. Fetch per payment, batched.
            const paymentIds = enriched
                .map(o => o.payments?.[0]?.id)
                .filter((id: any) => id != null);
            if (paymentIds.length > 0) {
                const taxByPayment: Record<string, number> = {};
                for (let i = 0; i < paymentIds.length; i += BATCH) {
                    const batch = paymentIds.slice(i, i + BATCH);
                    const results = await Promise.allSettled(
                        batch.map(async (pid: any) => ({ pid, tax: await this.fetchMpPaymentTax(pid) }))
                    );
                    for (const r of results) {
                        if (r.status === 'fulfilled') taxByPayment[String(r.value.pid)] = r.value.tax;
                    }
                }
                for (const o of enriched) {
                    const pid = o.payments?.[0]?.id;
                    if (pid != null && taxByPayment[String(pid)] != null) {
                        o._taxAmount = taxByPayment[String(pid)];
                    }
                }
            }

            return enriched;
        } catch (e) {
            console.error('meliService.getOrdersFiltered error:', e);
            return [];
        }
    }

    async getQuestionsCount() {
        const creds = this.getCredentials();
        if (!creds) return 0;
        try {
            const response = await this.fetchWithAuth(`/questions/search?seller_id=${creds.id}&status=UNANSWERED`);
            if (!response.ok) {
                if (response.status === 403) throw new Error('forbidden');
                return 0;
            }
            const data = await response.json();
            return data.total || 0;
        } catch (e: any) {
            if (e.message === 'forbidden') throw e;
            return 0;
        }
    }

    async getUnreadMessagesCount() {
        const creds = this.getCredentials();
        if (!creds) return 0;
        const variants = [`/messages/unread?role=seller`, `/messages/packs/unread?role=seller`];
        for (const url of variants) {
            try {
                console.log(`MeliService: Trying unread count from ${url}`);
                const response = await this.fetchWithAuth(url);
                if (response.ok) {
                    const data = await response.json();
                    if (data.unread_count !== undefined) {
                        console.log(`MeliService: Unread count found (${data.unread_count}) using ${url}`);
                        return data.unread_count;
                    }
                }
            } catch (e) { }
        }
        return 0;
    }

    async getItemsBreakdown() {
        const creds = this.getCredentials();
        if (!creds) return { total: 0, active: 0, paused: 0, premium: 0, classic: 0 };
        try {
            const userData = await this.getUserData();
            const siteId = userData?.site_id || 'MLM';
            let premiumId = 'gold_pro', classicId = 'gold_special';
            try {
                const ltRes = await this.fetchWithAuth(`/sites/${siteId}/listing_types`);
                const ltData = await ltRes.json();
                const premium = ltData.find((l: any) => l.id.includes('pro') || l.id.includes('premium'));
                const classic = ltData.find((l: any) => l.id.includes('special') || l.id.includes('classic'));
                if (premium) premiumId = premium.id;
                if (classic) classicId = classic.id;
            } catch (e) { if (siteId === 'MLA') premiumId = 'gold_special'; }

            const [activeRes, pausedRes, premiumRes, classicRes] = await Promise.all([
                this.fetchWithAuth(`/users/${creds.id}/items/search?status=active&limit=0`).catch(() => null),
                this.fetchWithAuth(`/users/${creds.id}/items/search?status=paused&limit=0`).catch(() => null),
                this.fetchWithAuth(`/users/${creds.id}/items/search?status=active&listing_type_id=${premiumId}&limit=0`).catch(() => null),
                this.fetchWithAuth(`/users/${creds.id}/items/search?status=active&listing_type_id=${classicId}&limit=0`).catch(() => null)
            ]);

            const active = activeRes ? await activeRes.json() : { paging: { total: 0 } };
            const paused = pausedRes ? await pausedRes.json() : { paging: { total: 0 } };
            const premium = premiumRes ? await premiumRes.json() : { paging: { total: 0 } };
            const classic = classicRes ? await classicRes.json() : { paging: { total: 0 } };

            return {
                total: (active.paging?.total || 0) + (paused.paging?.total || 0),
                active: active.paging?.total || 0,
                paused: paused.paging?.total || 0,
                premium: premium.paging?.total || 0,
                classic: classic.paging?.total || 0
            };
        } catch (e) { return { total: 0, active: 0, paused: 0, premium: 0, classic: 0 }; }
    }

    async getQuestions(status = 'UNANSWERED') {
        const creds = this.getCredentials();
        if (!creds) return [];
        try {
            const response = await this.fetchWithAuth(`/questions/search?seller_id=${creds.id}&status=${status}&limit=20&sort=date_created_desc`);
            const data = await response.json();
            const questions = data.questions || data.results || [];

            const questionsWithItems = await Promise.all(
                questions.map(async (q: any) => {
                    if (q.item_id) {
                        try {
                            const item = await this.getItem(q.item_id);
                            return { ...q, item };
                        } catch (e) {
                            console.warn(`Failed to fetch item ${q.item_id}:`, e);
                        }
                    }
                    return q;
                })
            );

            if (questions.length === 0 && status === 'UNANSWERED') {
                console.log("MeliService: No unanswered questions, tried fetching any recent questions as fallback...");
                const fallbackResponse = await this.fetchWithAuth(`/questions/search?seller_id=${creds.id}&limit=5`);
                const fallbackData = await fallbackResponse.json();
                return fallbackData.questions || fallbackData.results || [];
            }

            return questionsWithItems;
        } catch (e) {
            console.error('Error fetching questions:', e);
            return [];
        }
    }

    async getAnsweredQuestions(limit = 20) {
        return this.getQuestions('ANSWERED');
    }

    async getMessages(limit = 20) {
        const creds = this.getCredentials();
        if (!creds) return [];

        const endpoints = [
            `/messages/search?seller_id=${creds.id}&role=seller`,
            `/conversations/search?seller_id=${creds.id}&limit=${limit}`,
            `/messages/packs/search?seller_id=${creds.id}&role=seller`,
        ];

        let allMessages: any[] = [];
        for (const url of endpoints) {
            try {
                console.log(`MeliService: Fetching messages from ${url}`);
                const response = await this.fetchWithAuth(url);

                if (!response.ok) {
                    console.warn(`MeliService: Failed to fetch messages from ${url} (${response.status})`);
                    continue;
                }

                const data = await response.json();
                const results = data.results || data.messages || data.conversations || [];

                const processed = results.map((m: any) => ({
                    ...m,
                    unread: m.unread === true || m.status === 'unread' || m.read === false || (m.unread_count && m.unread_count > 0)
                }));

                if (processed.length > 0) {
                    console.log(`MeliService: Metodo ${url} devolvió ${processed.length} mensajes.`);
                    allMessages = [...allMessages, ...processed];
                }
            } catch (e) {
                console.error("MeliService: Error in message loop:", e);
                continue;
            }
            await new Promise(r => setTimeout(r, 500));
        }

        const unique = new Map();
        allMessages.forEach(m => {
            const id = m.pack_id || m.id;
            if (id && !unique.has(id.toString())) {
                unique.set(id.toString(), m);
            }
        });

        return Array.from(unique.values());
    }

    async getItem(itemId: string, customToken?: string) {
        if (!itemId) return null;
        try {
            const response = await this.fetchWithAuth(`/items/${itemId}`, {}, customToken);
            return await response.json();
        } catch (e) { return null; }
    }

    // ML's multi-get: up to 20 ids per request, only the status fields. Returns
    // one entry per requested id, in order — the item body, or ML's own error
    // body for that id (e.g. status 404 for a listing that no longer exists,
    // the same shape getItem returns). Throws if the request itself fails.
    async getItemsStatus(itemIds: string[], customToken?: string): Promise<any[]> {
        const response = await this.fetchWithAuth(`/items?ids=${itemIds.join(',')}&attributes=id,status,sub_status,seller_id`, {}, customToken);
        if (!response.ok) throw new Error(`ML multiget HTTP ${response.status}`);
        const entries: any[] = await response.json();
        return itemIds.map((id, idx) =>
            (entries.find(e => e?.body?.id === id) ?? entries[idx])?.body ?? null
        );
    }

    async getItems(itemIds: string[]) {
        if (!itemIds || !itemIds.length) return [];
        try {
            const cleanIds = [...new Set(itemIds.filter(id => !!id))];
            if (!cleanIds.length) return [];
            const response = await this.fetchWithAuth(`/items?ids=${cleanIds.join(',')}`);
            return await response.json();
        } catch (e) { return []; }
    }

    async getClaims(limit = 10) {
        const creds = this.getCredentials();
        if (!creds) return [];
        try {
            const response = await this.fetchWithAuth(`/claims/search?seller_id=${creds.id}&limit=${limit}`);
            const data = await response.json();
            return data.results || [];
        } catch (e) { return []; }
    }

    private calculateAverageResponseTime(questions: any[]) {
        if (!questions || questions.length === 0) return 0;
        let totalDiff = 0, count = 0;
        questions.forEach(q => {
            if (q.answer && q.date_created && q.answer.date_created) {
                totalDiff += (new Date(q.answer.date_created).getTime() - new Date(q.date_created).getTime());
                count++;
            }
        });
        return count === 0 ? 0 : Math.round((totalDiff / count) / 60000);
    }

    async getDashboardMetrics() {
        if (this.statsCache && (Date.now() - this.lastStatsFetch < 60000)) {
            console.log("MeliService: Devolviendo métricas desde caché.");
            return this.statsCache;
        }
        try {
            console.log("MeliService: Iniciando descarga paralela de métricas...");

            const permissionErrors: string[] = [];

            const [user, balance, orders, unreadCount, unreadMessages, itemsBreakdown, answeredQuestions] = await Promise.all([
                this.getUserData().catch((e) => { console.error("MeliService: Error fetching user data:", e); return null; }),
                this.getBalance().catch((e) => { console.error("MeliService: Error fetching balance:", e); return null; }),
                this.getOrders(20).catch((e) => {
                    console.error("MeliService: Error fetching orders:", e);
                    if (e.message === 'forbidden') permissionErrors.push('orders');
                    return [];
                }),
                this.getQuestionsCount().catch((e) => {
                    console.error("MeliService: Error fetching unread questions count:", e);
                    if (e.message === 'forbidden') permissionErrors.push('questions');
                    return 0;
                }),
                this.getUnreadMessagesCount().catch((e) => { console.error("MeliService: Error fetching unread messages count:", e); return 0; }),
                this.getItemsBreakdown().catch((e) => { console.error("MeliService: Error fetching items breakdown:", e); return null; }),
                this.getAnsweredQuestions().catch((e) => { console.error("MeliService: Error fetching answered questions:", e); return []; }),
            ]);

            const now = new Date();
            const todayISO = now.toISOString().split('T')[0];
            const todayLocal = now.toLocaleDateString('en-CA');

            const ordersToday = (orders || []).filter((o: any) => {
                const date = o.date_created || o.date_closed;
                if (!date) return false;
                const dateParts = date.split('T')[0];
                return dateParts === todayISO || dateParts === todayLocal;
            });

            const salesToday = ordersToday.length;
            const incomeToday = ordersToday.reduce((acc: number, o: any) => acc + (o.total_amount || 0), 0);
            const responseTime = this.calculateAverageResponseTime(answeredQuestions);

            this.statsCache = {
                user: {
                    ...user,
                    nickname: user?.nickname || 'Vendedor',
                    reputation: user?.seller_reputation?.level_id || 'unknown',
                    power_seller_status: user?.seller_reputation?.power_seller_status,
                    transactions: user?.seller_reputation?.transactions?.total || 1,
                    completed: user?.seller_reputation?.transactions?.completed || 0
                },
                balance: {
                    total: balance?.total_amount ?? balance?.balance ?? user?.mercadopago_account?.balance ?? 0,
                    available: (balance as any)?.computed ? null : (balance?.available_balance ?? balance?.available ?? user?.mercadopago_account?.available_balance ?? 0),
                    unavailable: balance?.unavailable_balance ?? balance?.unavailable ?? 0,
                    nextReleaseDate: (balance as any)?.next_release_date ?? null,
                    computed: (balance as any)?.computed ?? false,
                    error: (balance as any)?.error || null
                },
                itemsCount: itemsBreakdown?.total || 0,
                itemsBreakdown: itemsBreakdown || { total: 0, active: 0, paused: 0, premium: 0, classic: 0 },
                stats: {
                    salesToday, incomeToday, avgTicket: salesToday > 0 ? incomeToday / salesToday : 0,
                    questionsUnanswered: unreadCount || 0,
                    messagesUnread: unreadMessages || 0,
                    questionsToday: unreadCount || 0,
                    responseTime: responseTime > 0 ? `${responseTime} min` : 'N/A'
                },
                permissionErrors
            };
            this.lastStatsFetch = Date.now();
            return this.statsCache;
        } catch (error) {
            console.error("MeliService: Error en DashboardMetrics:", error);
            throw error;
        }
    }

    async answerQuestion(questionId: string | number, text: string) {
        const creds = this.getCredentials();
        if (!creds) throw new Error("No credentials");

        const response = await this.fetchWithAuth(`/answers`, {
            method: 'POST',
            body: JSON.stringify({
                question_id: questionId,
                text: text
            })
        });

        if (!response.ok) {
            const err = await response.text();
            throw new Error(`Failed to answer question: ${err}`);
        }

        return await response.json();
    }

    async sendMessage(packId: string | number, text: string, receiverId: string | number) {
        const creds = this.getCredentials();
        if (!creds) throw new Error("No credentials");

        const response = await this.fetchWithAuth(`/messages/packs/${packId}/sellers/${creds.id}?tag=post_sale`, {
            method: 'POST',
            body: JSON.stringify({
                from: { user_id: creds.id },
                to: { user_id: receiverId },
                text: text
            })
        });

        if (!response.ok) {
            const err = await response.text();
            console.error("SendMessage Error", err);
            throw new Error("No se pudo enviar el mensaje.");
        }

        return await response.json();
    }

    decrementUnansweredCount() {
        if (this.statsCache && this.statsCache.stats && this.statsCache.stats.questionsUnanswered > 0) {
            this.statsCache.stats.questionsUnanswered--;
            if (this.statsCache.stats.questionsToday > 0) {
                this.statsCache.stats.questionsToday--;
            }
        }
    }

    // ─── IMPORTER METHODS ────────────────────────────────────────────

    async publishItem(itemData: any, isDraft: boolean = false, customToken?: string): Promise<any> {
        const creds = customToken ? null : this.getCredentials();
        if (!creds && !customToken) throw new Error("No credentials");

        // Debug logging
        console.log('[Melidrop] publishItem called:', {
            hasCustomToken: !!customToken,
            hasRealCreds: !!creds,
            credsUserId: creds?.id,
            isDraft
        });

        const body = isDraft ? { ...itemData, status: 'paused' } : itemData;
        const response = await this.fetchWithAuth('/items', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body)
        }, customToken);
        const data = await response.json();
        if (!response.ok) {
            console.error('[Melidrop] ML publish error:', JSON.stringify(data, null, 2));
            console.error('[Melidrop] ML publish payload:', JSON.stringify(body, null, 2));
            // ML caps how many listings an account can create in a day.
            // Confirmed live on the test account after ~10,000 in 24 hours:
            // 403 {message: "daily_quota.reached", error: "Daily quota reached
            // per day. (10000)"} for every POST, checked before the item itself
            // (/items/validate still answers). Flagged so bulk runs stop instead
            // of failing every remaining product the same way.
            if (data?.message === 'daily_quota.reached') {
                const limit = Number(String(data.error ?? '').match(/\((\d+)\)/)?.[1]);
                return {
                    error: `Mercado Libre no deja crear más publicaciones hoy en esta cuenta: ya llegó a su límite de ${limit ? limit.toLocaleString('es-MX') : 'publicaciones'} por día.`,
                    cause: [],
                    raw: data,
                    quotaReached: true,
                };
            }
            return { error: data.message || "Error al publicar", cause: data.cause, raw: data };
        }
        return data;
    }

    // Vehicle parts, which Mercado Libre takes down unless the listing says
    // which vehicles they fit. Confirmed live: the 17 listings it took down
    // for "No indica los vehículos compatibles" in the owner's account were
    // all in MLM-VEHICLE_* domains (engine mounts, fog lights, door locks…).
    // The category's own catalog domain says so; its path catches parts trees
    // under another domain. null when ML doesn't answer: nothing is skipped.
    private categoryInfo = new Map<string, Promise<{ name: string; domain: string; path: string[] } | null>>();
    async vehiclePartsCategory(categoryId: string, customToken?: string): Promise<{ required: boolean; name: string; domain: string } | null> {
        if (!categoryId) return null;
        if (!this.categoryInfo.has(categoryId)) {
            this.categoryInfo.set(categoryId, (async () => {
                try {
                    const res = await this.fetchWithAuth(`/categories/${categoryId}`, {}, customToken);
                    if (!res.ok) return null;
                    const data = await res.json();
                    return {
                        name: String(data?.name ?? categoryId),
                        domain: String(data?.settings?.catalog_domain ?? ''),
                        path: (data?.path_from_root ?? []).map((p: any) => String(p?.name ?? '')),
                    };
                } catch {
                    return null;
                }
            })());
        }
        const info = await this.categoryInfo.get(categoryId)!;
        if (!info) {
            this.categoryInfo.delete(categoryId);
            return null;
        }
        const required = /^[A-Z]{3}-VEHICLE_/.test(info.domain)
            || (info.path[0] === 'Accesorios para Vehículos' && info.path.some(n => /^Refacciones/i.test(n)));
        return { required, name: info.name, domain: info.domain };
    }

    // Mercado Libre's own photo check (/moderations/pictures/diagnostic):
    // white background, minimum size, text or logos and watermarks, by
    // category. Confirmed live that photo problems took down 96 listings in
    // the owner's account. The cover becomes the first photo that passes as a
    // cover, and other photos it flags are left out. One call per photo,
    // without picture_type, answers for both the cover and the rest. A photo
    // ML couldn't check stays, as ML itself advises.
    async curatePictures(itemData: any, customToken?: string): Promise<{ payload: any; notes: string[] }> {
        const pictures: any[] = Array.isArray(itemData?.pictures) ? itemData.pictures.slice(0, 10) : [];
        if (pictures.length === 0 || !itemData?.category_id) return { payload: itemData, notes: [] };

        type Verdict = { cover: string[]; other: string[] } | null;
        const diagnose = async (pic: any): Promise<Verdict> => {
            const ref = pic?.id ? { picture_id: pic.id } : pic?.source ? { picture_url: pic.source } : null;
            if (!ref) return null;
            try {
                const res = await this.fetchWithAuth('/moderations/pictures/diagnostic', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ ...ref, context: { category_id: itemData.category_id, title: itemData.title } }),
                }, customToken);
                if (!res.ok) return null;
                const diagnostics: any[] = (await res.json())?.diagnostics ?? [];
                const issues = (type: string) => {
                    const d = diagnostics.find(x => String(x?.picture_type ?? '').replace(' ', '_') === type);
                    return d?.action === 'diagnostic' ? (d.detections ?? []).map((x: any) => String(x?.name ?? '')).filter(Boolean) : [];
                };
                return { cover: issues('thumbnail'), other: issues('other') };
            } catch {
                return null;
            }
        };
        const verdicts = await Promise.all(pictures.map(diagnose));
        if (verdicts.every(v => v === null)) return { payload: itemData, notes: [] };

        const WHY: Record<string, string> = {
            white_background: 'fondo no blanco', minimum_size: 'tamaño menor al mínimo',
            text_logo: 'textos o logos', watermark: 'marca de agua',
        };
        const describe = (names: string[]) => [...new Set(names.map(n => WHY[n] ?? n))].join(', ');
        const notes: string[] = [];

        // Cover: the first photo that passes as one; else the first ML couldn't
        // check; else the original first photo, flagged.
        let coverIndex = verdicts.findIndex(v => v !== null && v.cover.length === 0);
        if (coverIndex === -1) coverIndex = verdicts.findIndex(v => v === null);
        if (coverIndex === -1) {
            coverIndex = 0;
            notes.push(`Portada: ninguna foto pasa como portada (${describe(verdicts[0]?.cover ?? [])}); se dejó la primera.`);
        } else if (coverIndex > 0) {
            notes.push(`Portada: se usó la foto ${coverIndex + 1}; la primera tenía ${describe(verdicts[0]?.cover ?? [])}.`);
        }

        const kept: any[] = [pictures[coverIndex]];
        const droppedIssues: string[] = [];
        pictures.forEach((pic, i) => {
            if (i === coverIndex) return;
            const v = verdicts[i];
            if (v && v.other.length > 0) droppedIssues.push(...v.other);
            else kept.push(pic);
        });
        const droppedCount = pictures.length - kept.length;
        if (droppedCount > 0) {
            notes.push(`Fotos: se ${droppedCount === 1 ? 'quitó 1' : `quitaron ${droppedCount}`} por ${describe(droppedIssues)}.`);
        }
        return { payload: { ...itemData, pictures: kept }, notes };
    }

    // ML rejects some categories' listings for reasons that have a known, safe
    // fallback — retry once with an adjusted payload instead of failing the
    // whole publish. Shared by every call site that publishes an item
    // (AmazonImporter's initial publish, TestProductsPage's publish-to-real
    // and bulk-publish) so a fix here covers all of them — confirmed live
    // that publishing a sandbox-tested product to the real account can hit
    // body.required_fields/family_name even when the sandbox publish of the
    // same payload didn't, so every publish call site needs this, not just one.
    async publishItemWithFallbacks(itemData: any, isDraft: boolean = false, customToken?: string): Promise<any> {
        // Every publish path goes through here, so this is where brands and
        // ASINs on the user's blocklist (IP-complaint risk) are stopped. If the
        // list can't be read, nothing is published unchecked.
        let blocked;
        try {
            blocked = await publishBlocklist.checkPayload(itemData);
        } catch (e: any) {
            return { error: `No se publicó: ${e.message}`, cause: [] };
        }
        if (blocked) {
            return { error: `No se publicó: ${publishBlocklist.describe(blocked)} (riesgo de denuncia).`, cause: [], blocked: true };
        }
        // Vehicle parts are skipped (the owner's rule): without the vehicles
        // they fit, ML takes them down.
        const vehicle = itemData?.category_id ? await this.vehiclePartsCategory(itemData.category_id, customToken) : null;
        if (vehicle?.required) {
            return { error: `No se publicó: es una refacción de vehículo (${vehicle.name}) y Mercado Libre exige indicar los vehículos compatibles.`, cause: [], blocked: true };
        }

        let payload = itemData;
        const repairs: string[] = [];

        // Filler (an attribute's own name as its value): optional attributes
        // holding it are left out, required ones get the real value when the
        // title or Amazon has it. Done before the first try: ML accepts the
        // filler, so it never reports it.
        if (payload.category_id) {
            const fetched = await this.getCategoryAttributes(payload.category_id, customToken);
            const categoryAttributes = Array.isArray(fetched) ? fetched : [];
            const filler = fillerAttributeIds(payload.attributes, categoryAttributes);
            if (filler.optional.length > 0) {
                const names = new Map<string, string>(categoryAttributes.map((d: any) => [d.id, d.name]));
                payload = { ...payload, attributes: payload.attributes.filter((a: any) => !filler.optional.includes(a.id)) };
                repairs.push(...filler.optional.map(id => `${names.get(id) ?? id}: quitado (relleno)`));
            }
            if (filler.required.length > 0) {
                const fix = replacePlaceholders(payload.attributes, filler.required, {
                    title: payload.title ?? payload.family_name ?? '',
                    categoryAttributes,
                    amazonAttributes: await this.amazonAttributesFor(asinOf(payload)),
                });
                if (fix.changed) {
                    payload = { ...payload, attributes: fix.attributes };
                    repairs.push(...fix.filled);
                }
            }
        }

        const curated = await this.curatePictures(payload, customToken);
        payload = curated.payload;

        let result = await this.publishItem(payload, isDraft, customToken);

        // Some ML categories require family_name and reject title when it's provided.
        // Retry without title, using the original title as family_name instead.
        if (result.error && result.cause?.some((c: any) => c.message?.includes('family_name'))) {
            console.log('[Melidrop] Category requires family_name — retrying without title');
            const originalTitle = payload.title;
            payload = { ...payload };
            delete payload.title;
            payload.family_name = originalTitle;
            result = await this.publishItem(payload, isDraft, customToken);
        }

        // A title over the limit ML applies. Confirmed live: some domains cap
        // family_name at 60 even where their category's max_title_length says
        // 200 ("Family Name length is over of 60 character"). Cut after the
        // last whole word under the limit ML names, never inside one.
        let repairedTitle: string | undefined;
        const lengthCause = result.error && result.cause?.find((c: any) => {
            const text = `${c.code ?? ''} ${c.message ?? ''}`;
            // Too long only — item.title.minimum_length asks for the opposite.
            return /family.?name|title/i.test(text) && /length_invalid|over|exceed|too long/i.test(text) && !/minimum/i.test(text);
        });
        const field = payload.family_name ? 'family_name' : 'title';
        if (lengthCause && payload[field]) {
            const limit = Number(String(lengthCause.message ?? '').match(/(\d+)\s*char/i)?.[1]) || 60;
            const fitted = fitToWords(payload[field], limit);
            if (fitted && fitted !== payload[field]) {
                console.log(`[Melidrop] ${field} over ${limit} characters — retrying as "${fitted}"`);
                payload = { ...payload, [field]: fitted };
                repairedTitle = fitted;
                repairs.push(`Título: recortado a ${limit} caracteres, en palabra completa`);
                result = await this.publishItem(payload, isDraft, customToken);
            }
        }

        // Some categories reject the hardcoded WARRANTY_TYPE free-text value —
        // they expect one of a fixed set of value_ids instead. sale_terms are
        // optional enrichment, not required to publish, so drop them and retry
        // rather than fail the whole listing over a warranty label.
        if (result.error && result.cause?.some((c: any) => c.message?.toLowerCase().includes('sale term'))) {
            console.log('[Melidrop] Category rejects sale_terms — retrying without them');
            payload = { ...payload };
            delete (payload as any).sale_terms;
            result = await this.publishItem(payload, isDraft, customToken);
        }

        // Attributes ML reports as missing or invalid: completed from the
        // category's definitions, the title and the Amazon product (see
        // attributeRepair). A few rounds, since ML can report a problem only
        // once an earlier one is fixed. Callers save repairedAttributes so the
        // next publish starts from them.
        let unresolved: string[] = [];
        let unresolvedIds: string[] = [];
        let definitions: any[] = [];
        const askedAi = new Set<string>();
        for (let round = 0; round < 3 && result.error && hasRepairableCauses(result.cause); round++) {
            const categoryAttributes = await this.getCategoryAttributes(payload.category_id, customToken);
            definitions = Array.isArray(categoryAttributes) ? categoryAttributes : [];
            // Amazon is only asked when there are values to look up — not for
            // problems solved by dropping or swapping a value.
            const { missing, invalid, packageDimensions, titleGender } = analyzeCauses(result.cause, categoryAttributes);
            const needsAmazon = missing.size > 0 || invalid.size > 0 || packageDimensions;
            const amazonAttributes = needsAmazon ? await this.amazonAttributesFor(asinOf(payload)) : null;
            const title = payload.title ?? payload.family_name ?? '';
            let repair = repairAttributes(payload.attributes, result.cause, { title, categoryAttributes, amazonAttributes });
            // What neither the title nor Amazon's catalog fields give directly is
            // asked of the AI, once per attribute: it reads the whole product the
            // way a seller would. Tried on 25 of the products left for the seller
            // to fill in by hand: it completed 20 from their Amazon bullet points
            // and attributes, and answered null where the data doesn't say.
            const toAsk = repair.unresolvedIds.filter(id => aiMayFill(id) && !askedAi.has(id));
            if (toAsk.length > 0) {
                toAsk.forEach(id => askedAi.add(id));
                const current = new Map<string, string>((payload.attributes ?? []).map((a: any) => [a.id, a.value_name]));
                const rejected = new Map<string, string>(
                    [...invalid, ...(titleGender ? ['GENDER'] : [])].filter(id => current.get(id)).map(id => [id, current.get(id)!]));
                const productInfo = amazonSummary(amazonAttributes);
                const answers = await this.attributesFromAi(title, productInfo, toAsk, definitions, rejected);
                repair = applyAiValues(repair, answers, definitions, `${title}\n${productInfo}`);
            }
            unresolved = repair.unresolved;
            unresolvedIds = repair.unresolvedIds;
            if (!repair.changed) break;
            repairs.push(...repair.filled, ...repair.dropped.map(name => `${name}: quitado (valor no válido)`));
            console.log('[Melidrop] Retrying with repaired attributes:', repairs);
            payload = { ...payload, attributes: repair.attributes };
            result = await this.publishItem(payload, isDraft, customToken);
        }
        if (repairs.length > 0) {
            result.repairedAttributes = payload.attributes;
            result.attributeRepairs = repairs;
        }
        if (curated.notes.length > 0) result.pictureNotes = curated.notes;
        if (repairedTitle) result.repairedTitle = repairedTitle;
        if (result.error && unresolved.length > 0 && hasRepairableCauses(result.cause)) {
            result.cause = [
                { type: 'error', code: 'melidrop.attributes.unresolved', message: `Faltan datos que no están en Amazon ni en el título, y la IA no pudo deducir: ${unresolved.join(', ')}` },
                ...(result.cause ?? []),
            ];
            // What the seller has to fill in by hand, with what the form needs
            // to ask for each (type, units, the category's values).
            const byId = new Map(definitions.map((d: any) => [d.id, d]));
            result.missingAttributes = [...new Set(unresolvedIds)].map(id => attributeFormDef(byId.get(id), id));
        }
        const unfixable = result.error ? explainUnfixable(result.cause) : [];
        if (unfixable.length > 0) {
            result.cause = [
                ...unfixable.map(message => ({ type: 'error', code: 'melidrop.unfixable', message })),
                ...(result.cause ?? []),
            ];
        }

        return result;
    }

    // The AI's values for required attributes nothing else could fill (see
    // ai-importer's fillAttributes), with what each attribute takes and any
    // value ML already rejected; checked by applyAiValues before any is used.
    private async attributesFromAi(title: string, productInfo: string, ids: string[], definitions: any[], rejected: Map<string, string>): Promise<Record<string, any>> {
        const byId = new Map<string, any>(definitions.map((d: any) => [d.id, d]));
        const attributes = ids.filter(id => byId.has(id)).map(id => {
            const def = byId.get(id);
            return { ...attributeFormDef(def, id), hint: def.hint ?? def.tooltip ?? undefined, rejected: rejected.get(id) };
        });
        return attributes.length > 0 ? aiImporterService.fillAttributes(title, productInfo, attributes) : {};
    }

    // Amazon catalog attributes for attributeRepair — null without an ASIN,
    // an Amazon connection or an answer. Only answers are cached, so a failed
    // lookup is tried again next time.
    private async amazonAttributesFor(asin: string | null): Promise<Record<string, any[]> | null> {
        if (!asin) return null;
        const cached = this.amazonAttrsCache.get(asin);
        if (cached) return cached;
        try {
            const attrs = await amazonService.getCatalogAttributes(asin);
            this.amazonAttrsCache.set(asin, attrs);
            return attrs;
        } catch (e) {
            console.warn(`[Melidrop] ${asin}: no Amazon data for attribute repair:`, e);
            return null;
        }
    }

    async postDescription(meliId: string, descriptionText: string, customToken?: string): Promise<void> {
        try {
            // First attempt: plain_text format
            const response = await this.fetchWithAuth(`/items/${meliId}/description`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ plain_text: descriptionText })
            }, customToken);

            if (!response.ok) {
                const errData = await response.text();
                let errJson: any = {};
                try { errJson = JSON.parse(errData); } catch { /* ignore */ }

                // Some categories don't accept plain_text — retry with HTML format
                if (errJson.error === 'DESCRIPTION_PLAIN_TEXT_NOT_ALLOWED' || response.status === 400) {
                    console.warn(`[Melidrop] plain_text rejected, retrying with HTML for item ${meliId}`);
                    const htmlBody = descriptionText
                        .split('\n')
                        .map(line => line.trim() ? `<p>${line.replace(/</g, '&lt;').replace(/>/g, '&gt;')}</p>` : '')
                        .join('');

                    const retryResponse = await this.fetchWithAuth(`/items/${meliId}/description`, {
                        method: 'PUT',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ content: htmlBody, type: 'text/html' })
                    }, customToken);

                    if (!retryResponse.ok) {
                        const retryErr = await retryResponse.text();
                        console.error(`[Melidrop] Failed to post description (HTML fallback ${retryResponse.status}):`, retryErr);
                    } else {
                        console.log(`[Melidrop] Description posted successfully (HTML) for item ${meliId}`);
                    }
                    return;
                }

                console.error(`[Melidrop] Failed to post description (${response.status}):`, errData);
                return;
            }

            console.log(`[Melidrop] Description posted successfully for item ${meliId}`);
        } catch (e) {
            console.error('[Melidrop] Error posting description:', e);
        }
    }

    async validateItem(itemData: any): Promise<{ valid: boolean; errors: any[] }> {
        // MercadoLibre has a validation endpoint
        try {
            const response = await this.fetchWithAuth('/items/validate', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(itemData)
            });
            if (response.status === 200 || response.status === 204) {
                return { valid: true, errors: [] };
            }
            const data = await response.json();
            return { valid: false, errors: data.cause || data.error ? [data] : [] };
        } catch (e) {
            return { valid: false, errors: [{ message: 'Error de validación' }] };
        }
    }

    // opts lets callers check a DIFFERENT account than the real one — e.g. the
    // sandbox test user, whose items live in a completely separate ML catalog.
    // Without this, sandbox publishes had no duplicate protection at all: every
    // "Probar (sandbox)" click created a brand-new listing under the test user.
    async checkDuplicate(asin: string, opts?: { token: string; userId: string | number }): Promise<{ isDuplicate: boolean; existingItem?: any }> {
        const userId = opts?.userId ?? this.getCredentials()?.id;
        if (!userId) return { isDuplicate: false };
        try {
            // Search all items (no status filter) — a freshly published item may be
            // 'under_review' or 'inactive' and wouldn't appear in active/paused only.
            // seller_sku is the filter ML honors (it matches seller_custom_field
            // and the SELLER_SKU attribute). Confirmed live that the
            // seller_custom_field filter used before is silently ignored: on the
            // test account every search returned the same first items of its
            // 3,715, so a repeated ASIN was only caught by luck.
            const response = await this.fetchWithAuth(`/users/${userId}/items/search?seller_sku=${encodeURIComponent(asin)}&limit=5`, {}, opts?.token);
            const data = response.ok ? await response.json() : null;
            if (data?.results && data.results.length > 0) {
                for (const itemId of data.results) {
                    const itemRes = await this.fetchWithAuth(`/items/${itemId}?attributes=seller_custom_field,status,attributes`, {}, opts?.token);
                    if (!itemRes.ok) continue;
                    const itemData = await itemRes.json();
                    const sku = itemData.seller_custom_field
                        ?? (itemData.attributes ?? []).find((a: any) => a?.id === 'SELLER_SKU')?.value_name;
                    // Consider any non-closed item as a duplicate
                    if (String(sku ?? '').toUpperCase() === asin.toUpperCase() && itemData.status !== 'closed') {
                        console.log(`[Melidrop] Duplicate found: ${asin} → ${itemId} (status: ${itemData.status})`);
                        return { isDuplicate: true, existingItem: { id: itemId, status: itemData.status } };
                    }
                }
            }
        } catch (e) {
            console.warn(`[Melidrop] checkDuplicate: ML search failed for ${asin}`, e);
        }
        // The real account only: Melidrop's own record of its listings, by
        // ASIN. Confirmed live that ML's search above can miss one — 35 of the
        // 40 listings ML took down as duplicates in the owner's account were
        // the same ASIN published twice. A listing ML has since closed or
        // deleted doesn't count; one ML can't confirm does.
        if (!opts && /^[A-Z0-9]{10}$/i.test(asin)) {
            try {
                const { data: { user } } = await supabase.auth.getUser();
                const { data: rows } = user
                    ? await supabase.from('products').select('meli_id')
                        .eq('user_id', user.id).not('meli_id', 'is', null)
                        .or(`sku.eq.${asin},asin.eq.${asin}`).limit(5)
                    : { data: [] as { meli_id: string }[] };
                for (const row of rows ?? []) {
                    const res = await this.fetchWithAuth(`/items/${row.meli_id}?attributes=id,status,sub_status`);
                    if (res.status === 404) continue;
                    const item = res.ok ? await res.json() : null;
                    const gone = item && (item.status === 'closed' || (Array.isArray(item.sub_status) && item.sub_status.includes('deleted')));
                    if (!gone) {
                        console.log(`[Melidrop] Duplicate found in Melidrop's catalog: ${asin} → ${row.meli_id} (status: ${item?.status ?? 'unconfirmed'})`);
                        return { isDuplicate: true, existingItem: { id: row.meli_id, status: item?.status ?? 'sin confirmar' } };
                    }
                }
            } catch (e) {
                console.warn(`[Melidrop] checkDuplicate: catalog check failed for ${asin}`, e);
            }
        }
        return { isDuplicate: false };
    }

    async getUserInfoByToken(token: string): Promise<{ id: number; nickname?: string; email?: string } | null> {
        try {
            const response = await this.fetchWithAuth('/users/me', {}, token);
            if (!response.ok) return null;
            return await response.json();
        } catch {
            return null;
        }
    }

    async updateItem(meliId: string, payload: { price?: number; available_quantity?: number; description?: { plain_text: string }; title?: string; shipping?: { handling_time?: number; mode?: string }; listing_type_id?: string }): Promise<{ ok: boolean; error?: string }> {
        try {
            const response = await this.fetchWithAuth(`/items/${meliId}`, {
                method: 'PUT',
                body: JSON.stringify(payload),
            });
            if (!response.ok) {
                const data = await response.json().catch(() => ({}));
                return { ok: false, error: data?.message ?? `HTTP ${response.status}` };
            }
            return { ok: true };
        } catch (e: any) {
            return { ok: false, error: e.message };
        }
    }

    // customToken: publishing to the test user mustn't depend on the real
    // account's token being valid (the definitions are the same either way).
    async getCategoryAttributes(categoryId: string, customToken?: string): Promise<any[]> {
        const cached = this.categoryAttrsCache.get(categoryId);
        if (cached) return cached;
        try {
            const response = await this.fetchWithAuth(`/categories/${categoryId}/attributes`, {}, customToken);
            if (!response.ok) return [];
            const data = await response.json();
            // Only cache genuine successes — a transient failure returns [] uncached
            // so the next call retries instead of being stuck with an empty schema.
            this.categoryAttrsCache.set(categoryId, data);
            return data;
        } catch (e) {
            return [];
        }
    }

    async searchCatalog(query: string, categoryId?: string, siteId: string = 'MLM'): Promise<string | null> {
        try {
            const encoded = encodeURIComponent(query.substring(0, 60));
            const catParam = categoryId ? `&category_id=${categoryId}` : '';
            const response = await this.fetchWithAuth(
                `/products/search?site_id=${siteId}&q=${encoded}${catParam}&limit=1&status=active`
            );
            if (!response.ok) return null;
            const data = await response.json();
            const firstResult = data.results?.[0];
            return firstResult?.id || null;
        } catch (e) {
            console.error('[Melidrop] Catalog search failed:', e);
            return null;
        }
    }

    async predictCategory(searchTerm: string, siteId: string = 'MLM'): Promise<any[]> {
        try {
            const encoded = encodeURIComponent(searchTerm);
            const response = await this.fetchWithAuth(`/sites/${siteId}/domain_discovery/search?q=${encoded}&limit=5`);
            if (!response.ok) return [];
            return await response.json();
        } catch (e) {
            return [];
        }
    }

    async uploadImage(imageUrl: string, customToken?: string): Promise<string | null> {
        try {
            const response = await this.fetchWithAuth('/pictures', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ source: imageUrl })
            }, customToken);
            if (!response.ok) {
                console.error(`[Melidrop] uploadImage failed (${response.status}) for ${imageUrl}:`, await response.text());
                return null;
            }
            const data = await response.json();
            return data.id || null;
        } catch (e: any) {
            console.error(`[Melidrop] uploadImage error for ${imageUrl}:`, e.message);
            return null;
        }
    }

    // Uploads a data: URL (e.g. a canvas-upscaled or AI-cleaned image) as a real file,
    // since ML's /pictures/items/upload endpoint requires multipart/form-data.
    // NOTE: this goes through meli-proxy as a base64 "multipart" descriptor rather
    // than a real FormData — mlProxyFetch JSON.stringifies its whole request body,
    // and JSON.stringify(FormData) silently serializes to "{}", losing the image
    // entirely (the proxy would forward an empty body and ML would reject it,
    // previously surfacing as ML's generic "error procesando la foto").
    async uploadImageBinary(dataUrl: string, customToken?: string): Promise<string | null> {
        try {
            const [header, base64] = dataUrl.split(',');
            const mimeType = header.match(/data:([^;]+)/)?.[1] || 'image/png';
            const response = await this.fetchWithAuth('/pictures/items/upload', { method: 'POST' }, customToken, {
                fieldName: 'file', fileName: 'image.png', mimeType, base64
            });
            if (!response.ok) {
                console.error(`[Melidrop] uploadImageBinary failed (${response.status}):`, await response.text());
                return null;
            }
            const data = await response.json();
            return data.id || null;
        } catch (e: any) {
            console.error('[Melidrop] uploadImageBinary error:', e.message);
            return null;
        }
    }

    async createTestUser(siteId: string = 'MLM'): Promise<any> {
        try {
            const response = await this.fetchWithAuth('/users/test_user', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ site_id: siteId })
            });
            const data = await response.json();
            if (!response.ok) throw new Error(data.message || "Error al crear usuario de prueba");
            return data;
        } catch (e) {
            console.error("Meli createTestUser error:", e);
            throw e;
        }
    }

    /**
     * Authenticate a test user (resource owner password flow) and return their access_token.
     * ML test users use this flow: https://developers.mercadolibre.com/es_ar/autenticacion-y-autorizacion
     */
    async loginTestUser(testUserEmail: string, testUserPassword: string): Promise<string | null> {
        const creds = this.getCredentials();
        if (!creds) throw new Error("No hay credenciales de MercadoLibre configuradas");

        try {
            const body = new URLSearchParams({
                grant_type: 'password',
                client_id: creds.appId,
                client_secret: creds.secret,
                username: testUserEmail,
                password: testUserPassword
            });
            const response = await mlProxyFetch({
                url: `${this.baseUrl}/oauth/token`,
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Accept': 'application/json' },
                body: body.toString()
            });
            if (!response.ok) {
                const err = await response.text();
                throw new Error(`Error de autenticación: ${err}`);
            }
            const data = await response.json();
            return data.access_token || null;
        } catch (e: any) {
            console.error("meliService.loginTestUser error:", e.message);
            throw e;
        }
    }

    async autoRefreshTestUserToken(force = false): Promise<string | null> {
        try {
            const { data: { user } } = await supabase.auth.getUser();
            if (!user) return null;

            const { data } = await supabase
                .from('user_connections')
                .select('meli_test_user')
                .eq('user_id', user.id)
                .maybeSingle();

            const testUser = data?.meli_test_user;
            if (!testUser?.access_token && !testUser?.refresh_token && !testUser?.password) return null;

            // Check if token is still fresh (has more than 1 hour left).
            // force=true skips this (e.g. ML revoked the token before its expiry).
            if (!force && testUser.token_expires_at) {
                const expiresAt = new Date(testUser.token_expires_at).getTime();
                if (Date.now() + 3600000 < expiresAt) {
                    return testUser.access_token || null;
                }
            }

            let newToken: string | null = null;
            let newRefreshToken: string | null = null;
            let expiresInMs = 6 * 3600 * 1000;

            // Preferred: silent renewal with the OAuth refresh_token (no popup, no password).
            // ML rotates refresh tokens on every use — the new one MUST be saved.
            if (testUser.refresh_token) {
                const creds = this.getCredentials();
                if (creds) {
                    try {
                        const body = new URLSearchParams({
                            grant_type: 'refresh_token',
                            client_id: creds.appId,
                            client_secret: creds.secret,
                            refresh_token: testUser.refresh_token,
                        });
                        const res = await mlProxyFetch({
                            url: `${this.baseUrl}/oauth/token`,
                            method: 'POST',
                            headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Accept': 'application/json' },
                            body: body.toString()
                        });
                        if (res.ok) {
                            const tok = await res.json();
                            newToken = tok.access_token ?? null;
                            newRefreshToken = tok.refresh_token ?? null;
                            if (tok.expires_in) expiresInMs = tok.expires_in * 1000;
                        } else {
                            console.warn('[Melidrop] Test user refresh_token grant failed:', res.status);
                        }
                    } catch (e) {
                        console.warn('[Melidrop] Test user refresh_token grant error:', e);
                    }
                }
            }

            // Legacy fallback: re-login with saved email+password (password grant).
            if (!newToken && testUser.email && testUser.password) {
                newToken = await this.loginTestUser(testUser.email, testUser.password);
            }

            if (!newToken) return null;

            const updatedTestUser = {
                ...testUser,
                access_token: newToken,
                ...(newRefreshToken ? { refresh_token: newRefreshToken } : {}),
                token_expires_at: new Date(Date.now() + expiresInMs).toISOString()
            };

            await supabase
                .from('user_connections')
                .upsert({ user_id: user.id, meli_test_user: updatedTestUser }, { onConflict: 'user_id' });

            console.log('[Melidrop] Test user token auto-refreshed successfully');
            return newToken;
        } catch (e: any) {
            console.warn('[Melidrop] Auto-refresh test user token failed:', e.message);
            return null;
        }
    }

    // customToken lets callers target the sandbox test-user's account instead of
    // the real one — a test product's meli_id lives in a completely separate ML
    // catalog, so deleting it with the real account's token silently fails
    // (item not found under that account) and orphans the sandbox listing.
    //
    // ML's own two steps for deleting a listing: close it, then mark it deleted
    // (one under review as "forbidden" takes only the second). Per ML's docs the
    // second can answer 409 "optimistic locking" until the first has settled, so
    // that one is retried after a pause. Done when the listing ends up closed or
    // is already gone; otherwise ML's reason comes back.
    async deleteItem(itemId: string, customToken?: string): Promise<{ ok: boolean; error?: string }> {
        const put = async (body: object) => {
            const res = await this.fetchWithAuth(`/items/${itemId}`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body)
            }, customToken);
            return { ok: res.ok, status: res.status, data: res.ok ? null : await res.json().catch(() => ({})) };
        };
        try {
            // Step 1: Set status to closed
            const closed = await put({ status: 'closed' });
            if (!closed.ok) console.error("Meli deleteItem step 1 failed:", closed.data);

            // Step 2: Delete (hidden from user)
            let deleted = await put({ deleted: 'true' });
            for (let attempt = 1; deleted.status === 409 && attempt <= 3; attempt++) {
                await new Promise(resolve => setTimeout(resolve, 2000 * attempt));
                deleted = await put({ deleted: 'true' });
            }
            if (deleted.ok) return { ok: true };
            console.error("Meli deleteItem step 2 failed:", deleted.data);

            const check = await this.fetchWithAuth(`/items/${itemId}?attributes=status`, {}, customToken);
            if (check.status === 404) return { ok: true };
            const item = check.ok ? await check.json() : null;
            if (item?.status === 'closed') return { ok: true };
            const why = (closed.ok ? deleted.data : closed.data) ?? {};
            return { ok: false, error: why.message ?? `HTTP ${closed.ok ? deleted.status : closed.status}` };
        } catch (e: any) {
            console.error("Meli deleteItem exception:", e);
            return { ok: false, error: e.message };
        }
    }
}

export const meliService = new MeliService();
