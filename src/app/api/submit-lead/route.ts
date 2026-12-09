import { NextResponse } from "next/server";
import { randomUUID } from "crypto";
import { renewalInputSchema } from "@/lib/validation";
import { processLead } from "@/lib/engine";
import { buildCrmPayload, sendToCrm } from "@/lib/crm";
import {
  echeanceDate,
  FENETRE_BLOCAGE_JOURS,
  MESSAGE_SOLDE_TROP_PETIT,
  soldeTropPetit,
} from "@/lib/decision";
import {
  isValidVerificationToken,
  isVerificationEnabled,
  normalizePhone,
} from "@/lib/phoneVerification";

export const runtime = "nodejs";

export async function POST(request: Request) {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { success: false, error: "Corps de requête invalide." },
      { status: 400 }
    );
  }

  const parsed = renewalInputSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      {
        success: false,
        error: "Il manque quelques informations avant de pouvoir générer ton résultat.",
        issues: parsed.error.flatten().fieldErrors,
      },
      { status: 422 }
    );
  }

  const input = parsed.data;

  // Garde-fou serveur : trop loin d'avance, on n'envoie pas le lead à Michel,
  // peu importe comment la requête a été construite (même si le formulaire
  // bloque déjà ce cas côté client).
  const jours = Math.round(
    (echeanceDate(input.maturityMonth, input.maturityYear).getTime() - Date.now()) / (1000 * 60 * 60 * 24)
  );
  if (jours > FENETRE_BLOCAGE_JOURS) {
    return NextResponse.json(
      {
        success: false,
        error:
          "À plus de 120 jours de ton échéance, briser ton terme actuel coûterait cher en pénalité — ça ne vaut pas la peine de continuer pour l'instant. Reviens quand il restera 120 jours ou moins.",
      },
      { status: 422 }
    );
  }

  // Même garde-fou quand il reste trop peu à payer sur l'hypothèque (solde
  // seul, sans les dettes) : pas un lead pour Michel, donc rien au CRM.
  if (soldeTropPetit(input.balance)) {
    return NextResponse.json({ success: false, error: MESSAGE_SOLDE_TROP_PETIT }, { status: 422 });
  }

  // Numéro normalisé (+1XXXXXXXXXX) — refuse les faux numéros évidents.
  const phoneE164 = normalizePhone(input.phone);
  if (!phoneE164) {
    return NextResponse.json(
      { success: false, error: "Ce numéro ne semble pas valide. Entre un numéro à 10 chiffres." },
      { status: 422 }
    );
  }
  input.phone = phoneE164;

  // Vérification SMS obligatoire dès que Twilio est configuré.
  const verificationRequired = isVerificationEnabled();
  const verificationToken = (body as { verificationToken?: unknown }).verificationToken;
  if (verificationRequired && !isValidVerificationToken(verificationToken, phoneE164)) {
    return NextResponse.json(
      { success: false, error: "Confirme ton numéro avec le code reçu par texto.", needsVerification: true },
      { status: 403 }
    );
  }

  const leadId = randomUUID();

  try {
    const { result } = await processLead(input);

    // Une fois passés les garde-fous (échéance, solde minimum), tous les
    // verdicts valent un rappel de Michel.
    const crmPayload = buildCrmPayload(input, result.decision);
    if (verificationRequired) crmPayload.tags.push("Téléphone vérifié");
    const crm = await sendToCrm(crmPayload);
    if (!crm.ok) {
      console.error(crm.error);
    }

    return NextResponse.json({
      success: true,
      leadId,
      resultUrl: `/results/${leadId}`,
      result,
    });
  } catch (e) {
    console.error("LEAD_PROCESSING_FAILED", e);
    return NextResponse.json(
      { success: false, error: "Une erreur est survenue. Réessaie dans un instant." },
      { status: 500 }
    );
  }
}
