import { NextResponse } from "next/server";
import crypto from "crypto";
import { prisma } from "@/lib/prisma";

// Aviso (webhook) da Kiwify: compra aprovada, renovação, reembolso, chargeback.
// O endereço cadastrado na Kiwify leva ?chave=KIWIFY_CHAVE, para ninguém forjar aviso.
// Quem pagou fica com status "kiwify" e acesso até currentPeriodEnd (ver lib/acesso.ts).
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const DIA = 24 * 60 * 60 * 1000;

function iguais(a: string, b: string) {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length > 0 && x.length === y.length && crypto.timingSafeEqual(x, y);
}

export async function POST(req: Request) {
  const chave = new URL(req.url).searchParams.get("chave") || "";
  if (!process.env.KIWIFY_CHAVE || !iguais(chave, process.env.KIWIFY_CHAVE)) {
    return NextResponse.json({ ok: false }, { status: 401 });
  }

  let b: any = {};
  try { b = await req.json(); } catch { /* corpo vazio */ }

  const evento = String(b.webhook_event_type || "").toLowerCase();
  const status = String(b.order_status || "").toLowerCase();
  const email = String(b.Customer?.email || "").trim().toLowerCase();
  const tp = b.TrackingParameters || {};
  const src = String(tp.src || tp.sck || "").replace(/[^A-Za-z0-9_-]/g, "");
  const sub = b.Subscription || {};
  const proxima = sub.next_payment || sub.charges?.future?.[0]?.charge_date || null;
  console.log(`[kiwify] evento=${evento || "-"} status=${status || "-"} conta=${src ? "sim" : "nao"} proxima=${proxima || "-"}`);

  let ate: Date;
  if (/refund|chargeback/.test(evento) || ["refunded", "chargedback"].includes(status)) {
    ate = new Date(Date.now() - DIA); // reembolso ou estorno: tira o acesso
  } else if (/approved|renewed/.test(evento) || status === "paid") {
    const base = proxima && !isNaN(Date.parse(proxima)) ? Date.parse(proxima) : Date.now() + 31 * DIA;
    ate = new Date(base + 3 * DIA); // 3 dias de folga para a cobrança seguinte cair
  } else {
    // Cancelada ou atrasada: continua até o fim do que já foi pago.
    return NextResponse.json({ ok: true, ignorado: evento || status || "evento" });
  }

  // Acha a conta: primeiro pelo id que vai no link de pagamento, depois pelo e-mail da compra.
  let user = src ? await prisma.user.findUnique({ where: { id: src }, select: { id: true } }) : null;
  if (!user && email) {
    user = await prisma.user.findFirst({ where: { email: { equals: email, mode: "insensitive" } }, select: { id: true } });
  }
  if (!user) {
    console.log("[kiwify] conta não encontrada para o pagamento");
    return NextResponse.json({ ok: true, ignorado: "conta nao encontrada" });
  }

  await prisma.subscription.upsert({
    where: { userId: user.id },
    update: { status: "kiwify", currentPeriodEnd: ate },
    create: { userId: user.id, status: "kiwify", currentPeriodEnd: ate },
  });
  return NextResponse.json({ ok: true, ate: ate.toISOString().slice(0, 10) });
}
