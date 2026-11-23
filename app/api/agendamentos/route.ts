
async function obterToken() {
  const response = await fetch(`${process.env.API_BASE_URL}/login`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      accept: "*/*",
    },
    body: JSON.stringify({
      username: process.env.API_USERNAME,
      password: process.env.API_PASSWORD,
    }),
  });

  const data = await response.json();
  return data.token || data.access_token || data.data;
}

function converterDataBR(data: string) {
  const [dia, mes, ano] = data.split("/");
  return new Date(Number(ano), Number(mes) - 1, Number(dia));
}

function statusEhCancelado(status: string) {
  return String(status || "").trim().toUpperCase() === "CANCELADO";
}

function normalizarTexto(texto: string) {
  return String(texto || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toUpperCase();
}

const CLINICAS = [
  { id: 16595, nome: "DENTAL MED CENTER - CENTRO" },
  { id: 16656, nome: "DENTAL MED CENTER GOIANINHA" },
  { id: 16659, nome: "DENTAL MED CENTER - SANTA CRUZ" },
  { id: 16657, nome: "DENTAL MED CENTER PARNAMIRIM" },
];

async function identificarModalidade(
  token: string,
  prestador: string
): Promise<"clinico" | "ortodontia" | null> {
  const texto = normalizarTexto(prestador);

  const clinica = CLINICAS.find((item) => {
    const nome = normalizarTexto(item.nome);

    return (
      texto.includes(nome) ||
      (item.id === 16595 && texto.includes("CENTRO")) ||
      (item.id === 16656 && texto.includes("GOIANINHA")) ||
      (item.id === 16659 && texto.includes("SANTA CRUZ")) ||
      (item.id === 16657 && texto.includes("PARNAMIRIM"))
    );
  });

  if (!clinica) return null;

  const url =
    `${process.env.API_BASE_URL}/agenda-ddl-corpo-clinico` +
    `?idCooperativa=1055&idClinica=${clinica.id}`;

  const response = await fetch(url, {
    headers: {
      accept: "application/json",
      Authorization: `Bearer ${token}`,
    },
  });

  if (!response.ok) {
    throw new Error("Falha ao consultar profissionais da clínica");
  }

  const json = await response.json();

  const profissionais = (json.data || []).filter((item: any) => {
    const nome = normalizarTexto(item.dataTextField);

    return nome.length > 0 && texto.includes(nome);
  });

  // Não classificar quando não houver correspondência única.
  if (profissionais.length !== 1) return null;

  const marcador = String(
    profissionais[0].isOrtodontista
  ).trim();

  if (marcador === "1") return "ortodontia";
  if (marcador === "0") return "clinico";

  return null;
}

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);

  const carteirinha = searchParams.get("carteirinha");
  const tipo = searchParams.get("tipo");
  const plano = normalizarTexto(searchParams.get("plano") || "");

  if (!carteirinha) {
    return Response.json(
      {
        success: false,
        message: "Carteirinha não informada",
      },
      { status: 400 }
    );
  }

  try {
    const token = await obterToken();
    const idCooperativa = 1055;

    const hoje = new Date();

    const diaInicio = String(hoje.getDate()).padStart(2, "0");
    const mesInicio = String(hoje.getMonth() + 1).padStart(2, "0");
    const anoInicio = hoje.getFullYear();

    const dataInicio = `${mesInicio}/${diaInicio}/${anoInicio}`;

    const dataFimObj = new Date(
      hoje.getFullYear() + 1,
      hoje.getMonth(),
      hoje.getDate()
    );

    const diaFim = String(dataFimObj.getDate()).padStart(2, "0");
    const mesFim = String(dataFimObj.getMonth() + 1).padStart(2, "0");
    const anoFim = dataFimObj.getFullYear();

    const dataFim = `${mesFim}/${diaFim}/${anoFim}`;

    const url =
      `${process.env.API_BASE_URL}/agenda-beneficiario` +
      `?idCooperativa=${idCooperativa}` +
      `&carteirinha=${encodeURIComponent(carteirinha)}` +
      `&dataInicio=${dataInicio}` +
      `&dataFim=${dataFim}`;

    const response = await fetch(url, {
      method: "GET",
      headers: {
        accept: "application/json",
        Authorization: `Bearer ${token}`,
      },
    });

    const text = await response.text();
    let json: any = {};

    try {
      json = JSON.parse(text);
    } catch {
      return Response.json(
        {
          success: false,
          message: "A API de agendamentos não retornou JSON válido",
          status: response.status,
          url,
          raw: text,
        },
        { status: 500 }
      );
    }

    const hojeSemHora = new Date();
    hojeSemHora.setHours(0, 0, 0, 0);

    const agendamentos = json.data || [];

    const agendamentosFuturos = agendamentos.filter(
      (item: any) => {
        if (!item.dataAgenda) return false;
        if (statusEhCancelado(item.statusAgenda)) {
          return false;
        }

        const dataAgenda = converterDataBR(item.dataAgenda);
        dataAgenda.setHours(0, 0, 0, 0);

        return dataAgenda > hojeSemHora;
      }
    );

    const planoMisto =
      plano === "DENTAL EXCLUSIVE" ||
      plano === "DENTAL EXCLUSIVE ESTETICO";

    let agendamentosFiltrados = agendamentosFuturos;

    if (
      planoMisto &&
      (tipo === "clinico" || tipo === "ortodontia")
    ) {
      const classificados = await Promise.all(
        agendamentosFuturos.map(async (item: any) => ({
          item,
          modalidade: await identificarModalidade(
            token,
            item.prestador
          ),
        }))
      );

      const naoIdentificados = classificados.filter(
        (registro) => registro.modalidade === null
      );

      if (naoIdentificados.length > 0) {
        return Response.json(
          {
            success: false,
            message:
              "Não foi possível identificar a modalidade de todos os agendamentos futuros.",
            codigo: "MODALIDADE_NAO_IDENTIFICADA",
            quantidadeNaoIdentificada:
              naoIdentificados.length,
          },
          { status: 422 }
        );
      }

      agendamentosFiltrados = classificados
        .filter((registro) => registro.modalidade === tipo)
        .map((registro) => registro.item);
    }

    return Response.json({
      success: true,
      possuiAgendamentoFuturo:
        agendamentosFiltrados.length > 0,
      quantidade: agendamentosFiltrados.length,
      agendamentos: agendamentosFiltrados,
      dataInicio,
      dataFim,
      raw: json,
    });
  } catch (error: any) {
    return Response.json(
      {
        success: false,
        message: "Erro ao consultar agendamentos",
        detalhe: error.message,
      },
      { status: 500 }
    );
  }
}
