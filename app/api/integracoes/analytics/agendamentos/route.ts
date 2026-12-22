import "server-only";

import { NextRequest, NextResponse } from "next/server";
import { timingSafeEqual } from "node:crypto";
import { supabasePortalAdmin } from "../../../../../services/supabasePortalAdmin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const LIMITE_LOTE = 500;

type CampoData = "criado_em" | "cancelado_em";

type Intervalo = {
  inicio: string;
  fim: string;
};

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

function intervaloValido(inicio: string, fim: string) {
  return (
    dataValida(inicio) &&
    dataValida(fim) &&
    inicio <= fim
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
  competencia: Intervalo | null,
  lancamento: Intervalo | null
): Promise<Auditoria[]> {
  const registros: Auditoria[] = [];
  let offset = 0;

  while (true) {
    let consulta = supabasePortalAdmin
      .from("portal_agendamentos_auditoria")
      .select(
        "id_agendamento_datasys, usuario_id, origem, id_clinica, id_corpo_clinico, data_evento, hora_inicio, status, criado_em, confirmado_em, cancelado_em"
      )
      .order(campo, { ascending: false })
      .order("id_agendamento_datasys", {
        ascending: false,
      })
      .range(offset, offset + LIMITE_LOTE - 1);

    // Competência: data marcada para a consulta.
if (competencia) {
  const datas: string[] = [];

  let dia = competencia.inicio;

  while (dia <= competencia.fim) {
    const [ano, mes, diaMes] = dia.split("-");

    datas.push(`${diaMes}/${mes}/${ano}`);

    dia = adicionarDia(dia);
  }

  consulta = consulta.in("data_evento", datas);
}

    // Período de lançamento ou cancelamento.
    if (lancamento) {
      const campoFiltro = competencia
        ? "criado_em"
        : campo;

      consulta = consulta
        .gte(
          campoFiltro,
          inicioBrasiliaUTC(lancamento.inicio)
        )
        .lt(
          campoFiltro,
          inicioBrasiliaUTC(
            adicionarDia(lancamento.fim)
          )
        );
    }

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

    // Parâmetros antigos, mantidos por compatibilidade.
    const inicio = parametros.get("inicio") ?? "";
    const fim = parametros.get("fim") ?? "";

    // Novos parâmetros de competência.
    const consultaInicio =
      parametros.get("consulta_inicio") ?? "";

    const consultaFim =
      parametros.get("consulta_fim") ?? "";

    // Filtro especial de lançamento.
    const lancamentoInicio =
      parametros.get("lancamento_inicio") ?? "";

    const lancamentoFim =
      parametros.get("lancamento_fim") ?? "";

    const temPeriodoAntigo = Boolean(inicio || fim);

    const temCompetencia = Boolean(
      consultaInicio || consultaFim
    );

    const temLancamento = Boolean(
      lancamentoInicio || lancamentoFim
    );

    if (
      temPeriodoAntigo &&
      !intervaloValido(inicio, fim)
    ) {
      return responder(
        {
          success: false,
          mensagem: "Período inválido.",
        },
        400
      );
    }

    if (
      temCompetencia &&
      !intervaloValido(consultaInicio, consultaFim)
    ) {
      return responder(
        {
          success: false,
          mensagem: "Competência inválida.",
        },
        400
      );
    }

    if (
      temLancamento &&
      !intervaloValido(lancamentoInicio, lancamentoFim)
    ) {
      return responder(
        {
          success: false,
          mensagem: "Período de lançamento inválido.",
        },
        400
      );
    }

    if (
      temPeriodoAntigo &&
      (temCompetencia || temLancamento)
    ) {
      return responder(
        {
          success: false,
          mensagem:
            "Utilize os parâmetros antigos ou os novos filtros, sem misturá-los.",
        },
        400
      );
    }

    if (
      !temPeriodoAntigo &&
      !temCompetencia &&
      !temLancamento
    ) {
      return responder(
        {
          success: false,
          mensagem: "Informe um período de consulta.",
        },
        400
      );
    }

    const competencia: Intervalo | null =
      temCompetencia
        ? {
            inicio: consultaInicio,
            fim: consultaFim,
          }
        : null;

    const lancamento: Intervalo | null =
      temLancamento
        ? {
            inicio: lancamentoInicio,
            fim: lancamentoFim,
          }
        : temPeriodoAntigo
          ? { inicio, fim }
          : null;

    const realizados = await consultarAuditoria(
      "criado_em",
      competencia,
      lancamento
    );

    const cancelamentos = competencia
      ? realizados.filter(
          (r) =>
            r.status === "cancelado" &&
            r.cancelado_em !== null
        )
      : await consultarAuditoria(
          "cancelado_em",
          null,
          lancamento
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

    const confirmados = realizados.filter(
      (r) => r.status === "confirmado"
    ).length;

    const canceladosNaBase = realizados.filter(
      (r) => r.status === "cancelado"
    ).length;

    const funcionariosProdutivos = new Set(
      realizados
        .filter(
          (r) =>
            r.origem === "agente" ||
            r.origem === "admin"
        )
        .map((r) => r.usuario_id)
        .filter(Boolean)
    ).size;

    return responder({
      success: true,
      versao: temPeriodoAntigo ? 1 : 2,

      periodo: {
        inicio:
          competencia?.inicio ??
          lancamento?.inicio ??
          null,

        fim:
          competencia?.fim ??
          lancamento?.fim ??
          null,

        fuso: "America/Sao_Paulo",

        ...(temPeriodoAntigo
          ? {}
          : {
              modo: competencia
                ? lancamento
                  ? "competencia_e_lancamento"
                  : "competencia"
                : "lancamento",

              competencia,
              lancamento,

              criterio_cancelamentos: competencia
                ? "cancelamentos_dos_agendamentos_filtrados"
                : "data_efetiva_cancelamento",
            }),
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

        confirmados,
        cancelados_na_base: canceladosNaBase,

        outras_situacoes:
          realizados.length -
          confirmados -
          canceladosNaBase,

        funcionarios_produtivos:
          funcionariosProdutivos,

        percentual_autoagendamento:
          realizados.length > 0
            ? Number(
                (
                  (autoagendamentos /
                    realizados.length) *
                  100
                ).toFixed(2)
              )
            : 0,

        taxa_cancelamento:
          realizados.length > 0
            ? Number(
                (
                  (canceladosNaBase /
                    realizados.length) *
                  100
                ).toFixed(2)
              )
            : 0,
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