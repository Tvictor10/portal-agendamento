
import "server-only";

import { NextRequest, NextResponse } from "next/server";
import { timingSafeEqual } from "node:crypto";
import { supabasePortalAdmin } from "../../../../../services/supabasePortalAdmin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const LIMITE_LOTE = 500;

type CampoData = "criado_em" | "cancelado_em";

type Auditoria = {
  id_agendamento_datasys: string;
  usuario_id: string | null;
  origem: string;
  id_clinica: string;
  id_corpo_clinico: string;
  data_evento: string;
  hora_inicio: string;
  status: string;
  criado_em: string;
  confirmado_em: string | null;
  cancelado_em: string | null;
};

type DadosComplementares = {
  id: number;
  id_atendimento: number | null;
  unidade: string | null;
  dentista: string | null;
  especialidade: string | null;
};

function responder(dados: unknown, status = 200) {
  return NextResponse.json(dados, {
    status,
    headers: {
      "Cache-Control": "no-store",
    },
  });
}

function autorizado(request: NextRequest) {
  const chave = process.env.ANALYTICS_INTEGRATION_KEY;

  if (!chave || chave.length < 32) return false;

  const recebida =
    request.headers.get("authorization") ?? "";

  const esperado = Buffer.from(`Bearer ${chave}`);
  const informado = Buffer.from(recebida);

  return (
    esperado.length === informado.length &&
    timingSafeEqual(esperado, informado)
  );
}

function dataValida(valor: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(valor)) return false;

  const data = new Date(`${valor}T12:00:00Z`);

  return (
    !Number.isNaN(data.getTime()) &&
    data.toISOString().slice(0, 10) === valor
  );
}

function inicioBrasiliaUTC(data: string) {
  const referencia = new Date(`${data}T12:00:00Z`);

  const partes = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Sao_Paulo",
    timeZoneName: "shortOffset",
  }).formatToParts(referencia);

  const nomeFuso =
    partes.find((parte) => parte.type === "timeZoneName")
      ?.value ?? "GMT-3";

  const correspondencia = nomeFuso.match(
    /GMT([+-])(\d{1,2})(?::(\d{2}))?/
  );

  let deslocamento = -180;

  if (correspondencia) {
    deslocamento =
      (correspondencia[1] === "+" ? 1 : -1) *
      (Number(correspondencia[2]) * 60 +
        Number(correspondencia[3] ?? 0));
  }

  return new Date(
    Date.parse(`${data}T00:00:00Z`) -
      deslocamento * 60_000
  ).toISOString();
}

function adicionarDia(data: string) {
  const valor = new Date(`${data}T12:00:00Z`);
  valor.setUTCDate(valor.getUTCDate() + 1);
  return valor.toISOString().slice(0, 10);
}

async function consultarAuditoria(
  campo: CampoData,
  inicio: string,
  fim: string
): Promise<Auditoria[]> {
  const registros: Auditoria[] = [];
  let offset = 0;

  while (true) {
    let consulta = supabasePortalAdmin
      .from("portal_agendamentos_auditoria")
      .select(
        "id_agendamento_datasys, usuario_id, origem, id_clinica, id_corpo_clinico, data_evento, hora_inicio, status, criado_em, confirmado_em, cancelado_em"
      )
      .gte(campo, inicio)
      .lt(campo, fim)
      .order(campo, { ascending: false })
      .order("id_agendamento_datasys", {
        ascending: false,
      })
      .range(offset, offset + LIMITE_LOTE - 1);

    if (campo === "cancelado_em") {
      consulta = consulta
        .eq("status", "cancelado")
        .not("cancelado_em", "is", null);
    }

    const { data, error } = await consulta;

    if (error) throw new Error(error.message);

    const lote = (data ?? []) as Auditoria[];

    registros.push(...lote);

    if (lote.length < LIMITE_LOTE) break;

    offset += LIMITE_LOTE;
  }

  return registros;
}

export async function GET(request: NextRequest) {
  try {
    if (!autorizado(request)) {
      return responder(
        {
          success: false,
          mensagem: "Acesso não autorizado.",
        },
        401
      );
    }

    const parametros = request.nextUrl.searchParams;

    const inicio = parametros.get("inicio") ?? "";
    const fim = parametros.get("fim") ?? "";

    if (
      !dataValida(inicio) ||
      !dataValida(fim) ||
      inicio > fim
    ) {
      return responder(
        {
          success: false,
          mensagem: "Período inválido.",
        },
        400
      );
    }

    const dataInicio = inicioBrasiliaUTC(inicio);
    const dataFim = inicioBrasiliaUTC(adicionarDia(fim));

    // Agendamentos pela data de realização.
    const realizados = await consultarAuditoria(
      "criado_em",
      dataInicio,
      dataFim
    );

    // Cancelamentos pela data efetiva do cancelamento.
    const cancelamentos = await consultarAuditoria(
      "cancelado_em",
      dataInicio,
      dataFim
    );

    const todos = [...realizados, ...cancelamentos];

    const ids = [
      ...new Set(
        todos
          .map((r) => r.id_agendamento_datasys)
          .filter((id) => /^\d+$/.test(id))
          .map(Number)
          .filter(Number.isSafeInteger)
      ),
    ];

    const complementos =
      new Map<number, DadosComplementares>();

    // Consulta somente os dados necessários ao Analytics.
    for (let i = 0; i < ids.length; i += LIMITE_LOTE) {
      const loteIds = ids.slice(i, i + LIMITE_LOTE);
      let offset = 0;

      while (true) {
        const { data, error } = await supabasePortalAdmin
          .from("agendamentos_whatsapp")
          .select(
            "id, id_atendimento, unidade, dentista, especialidade"
          )
          .in("id_atendimento", loteIds)
          .order("id", { ascending: false })
          .range(offset, offset + LIMITE_LOTE - 1);

        if (error) throw new Error(error.message);

        const lote = (data ?? []) as DadosComplementares[];

        for (const registro of lote) {
          if (
            registro.id_atendimento !== null &&
            !complementos.has(registro.id_atendimento)
          ) {
            complementos.set(
              registro.id_atendimento,
              registro
            );
          }
        }

        if (lote.length < LIMITE_LOTE) break;

        offset += LIMITE_LOTE;
      }
    }

    const idsFuncionarios = [
      ...new Set(
        todos
          .map((r) => r.usuario_id)
          .filter((id): id is string => Boolean(id))
      ),
    ];

    const funcionarios = new Map<string, string>();

    for (
      let i = 0;
      i < idsFuncionarios.length;
      i += LIMITE_LOTE
    ) {
      const { data, error } = await supabasePortalAdmin
        .from("portal_usuarios")
        .select("id, nome")
        .in(
          "id",
          idsFuncionarios.slice(i, i + LIMITE_LOTE)
        );

      if (error) throw new Error(error.message);

      for (const funcionario of data ?? []) {
        funcionarios.set(
          funcionario.id,
          funcionario.nome
        );
      }
    }

    function formatar(registro: Auditoria) {
      const complemento = complementos.get(
        Number(registro.id_agendamento_datasys)
      );

      return {
        id_agendamento: registro.id_agendamento_datasys,

        funcionario_id: registro.usuario_id,

        funcionario:
          registro.origem === "cliente"
            ? "Autoagendamento"
            : funcionarios.get(registro.usuario_id ?? "") ??
              "Não identificado",

        origem: registro.origem,

        id_clinica: registro.id_clinica,

        unidade:
          complemento?.unidade?.trim() ||
          "Não informada",

        id_corpo_clinico: registro.id_corpo_clinico,

        dentista:
          complemento?.dentista?.trim() ||
          "Não informado",

        especialidade:
          complemento?.especialidade?.trim() ||
          "Não informada",

        data_consulta: registro.data_evento,
        horario: registro.hora_inicio,
        status: registro.status,
        criado_em: registro.criado_em,
        confirmado_em: registro.confirmado_em,
        cancelado_em: registro.cancelado_em,
      };
    }

    const autoagendamentos = realizados.filter(
      (r) => r.origem === "cliente"
    ).length;

    const atendimentoHumano = realizados.filter(
      (r) => r.origem === "agente" || r.origem === "admin"
    ).length;

    return responder({
      success: true,
      versao: 1,

      periodo: {
        inicio,
        fim,
        fuso: "America/Sao_Paulo",
      },

      indicadores: {
        total_agendamentos: realizados.length,
        atendimento_humano: atendimentoHumano,
        autoagendamentos,
        origem_nao_identificada:
          realizados.length -
          atendimentoHumano -
          autoagendamentos,
        cancelamentos: cancelamentos.length,
      },

      agendamentos: realizados.map(formatar),
      cancelamentos: cancelamentos.map(formatar),
    });
  } catch (error) {
    console.error("Erro na integração Analytics:", error);

    return responder(
      {
        success: false,
        mensagem:
          "Não foi possível consultar os agendamentos.",
      },
      500
    );
  }
}
