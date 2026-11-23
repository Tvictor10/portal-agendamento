async function obterToken() {
  const response = await fetch(`${process.env.API_BASE_URL}/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", accept: "*/*" },
    body: JSON.stringify({
      username: process.env.API_USERNAME,
      password: process.env.API_PASSWORD,
    }),
  });

  if (!response.ok) throw new Error("Falha ao autenticar na Datasys");
  const data = await response.json();
  const token = data.token || data.access_token || data.data;
  if (!token || typeof token !== "string") {
    throw new Error("Token de autenticação inválido");
  }
  return token;
}

function normalizarTexto(texto: string) {
  return String(texto || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toUpperCase();
}

function converterDataBR(data: string) {
  const [dia, mes, ano] = data.split("/").map(Number);
  if (!dia || !mes || !ano) return null;
  const resultado = new Date(ano, mes - 1, dia);
  if (
    resultado.getFullYear() !== ano ||
    resultado.getMonth() !== mes - 1 ||
    resultado.getDate() !== dia
  ) return null;
  return resultado;
}

function identificarClinicaPeloTexto(texto: string) {
  const valor = normalizarTexto(texto);
  if (valor.includes("SANTA CRUZ"))
    return { id: 16659, nome: "DENTAL MED CENTER - SANTA CRUZ" };
  if (valor.includes("GOIANINHA"))
    return { id: 16656, nome: "DENTAL MED CENTER GOIANINHA" };
  if (valor.includes("PARNAMIRIM"))
    return { id: 16657, nome: "DENTAL MED CENTER PARNAMIRIM" };
  if (valor.includes("CENTRO"))
    return { id: 16595, nome: "DENTAL MED CENTER - CENTRO" };
  return null;
}

type Ortodontista = {
  id: number;
  nome: string;
  nomeNormalizado: string;
};

async function buscarOrtodontistasDaClinica(
  token: string,
  idClinica: number
): Promise<Ortodontista[]> {
  const url =
    `${process.env.API_BASE_URL}/agenda-ddl-corpo-clinico` +
    `?idCooperativa=1055&idClinica=${idClinica}`;

  const response = await fetch(url, {
    method: "GET",
    headers: {
      accept: "application/json",
      Authorization: `Bearer ${token}`,
    },
  });
  if (!response.ok) throw new Error("Falha ao consultar profissionais da clínica");

  const json = await response.json();
  if (!Array.isArray(json.data)) {
    throw new Error("Lista de profissionais inválida na resposta da Datasys");
  }

  return json.data
    .filter((item: any) => String(item.isOrtodontista) === "1")
    .map((item: any) => ({
      id: Number(item.dataValueField),
      nome: String(item.dataTextField || "").trim(),
      nomeNormalizado: normalizarTexto(item.dataTextField),
    }))
    .filter((item: Ortodontista) =>
      Number.isFinite(item.id) && item.id > 0 && item.nomeNormalizado.length > 0
    );
}

function estaCancelado(status: unknown) {
  const valor = normalizarTexto(String(status || ""));
  return valor.includes("CANCEL") || valor.includes("DESMARC");
}

export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const carteirinha = searchParams.get("carteirinha")?.trim();

    if (!carteirinha) {
      return Response.json(
        { success: false, message: "Carteirinha não informada" },
        { status: 400 }
      );
    }

    const token = await obterToken();
    const parametros = new URLSearchParams({
      idCooperativa: "1055",
      carteirinha,
      dataInicio: "01/01/2020",
      dataFim: "12/31/2030",
    });
    const url = `${process.env.API_BASE_URL}/agenda-beneficiario?${parametros}`;

    const response = await fetch(url, {
      method: "GET",
      headers: {
        accept: "application/json",
        Authorization: `Bearer ${token}`,
      },
    });
    if (!response.ok) throw new Error("Falha ao consultar histórico de agendamentos");

    const json = await response.json();
    if (!Array.isArray(json.data)) {
      throw new Error("Histórico de agendamentos inválido na resposta da Datasys");
    }

    const agora = new Date();
    const hoje = new Date(agora.getFullYear(), agora.getMonth(), agora.getDate());
    const agendamentosOrdenados = json.data
      .filter((item: any) => {
        const data = converterDataBR(String(item.dataAgenda || ""));
        return (
          data !== null &&
          data < hoje &&
          Boolean(item.prestador) &&
          !estaCancelado(item.statusAgenda)
        );
      })
      .sort((a: any, b: any) =>
        (converterDataBR(b.dataAgenda)?.getTime() || 0) -
        (converterDataBR(a.dataAgenda)?.getTime() || 0)
      );

    // Cada clínica é consultada no máximo uma vez por requisição.
    const cacheOrtodontistas = new Map<number, Promise<Ortodontista[]>>();

    for (const agendamento of agendamentosOrdenados) {
      const clinicaEncontrada = identificarClinicaPeloTexto(
        String(agendamento.prestador)
      );
      if (!clinicaEncontrada) continue;

      let consulta = cacheOrtodontistas.get(clinicaEncontrada.id);
      if (!consulta) {
        consulta = buscarOrtodontistasDaClinica(token, clinicaEncontrada.id);
        cacheOrtodontistas.set(clinicaEncontrada.id, consulta);
      }

      const ortodontistas = await consulta;
      const prestadorNormalizado = normalizarTexto(agendamento.prestador);
      const ortodontistaEncontrado = ortodontistas.find((ortodontista) =>
        prestadorNormalizado.includes(ortodontista.nomeNormalizado)
      );
      if (!ortodontistaEncontrado) continue;

      return Response.json({
        success: true,
        possuiOrtodontistaAnterior: true,
        clinica: clinicaEncontrada,
        ortodontista: {
          id: ortodontistaEncontrado.id,
          nome: ortodontistaEncontrado.nome,
          dataUltimoAgendamento: agendamento.dataAgenda,
          horaUltimoAgendamento: agendamento.horaInicio,
          idAtendimento: agendamento.idAtendimento,
        },
        raw: json,
      });
    }

    return Response.json({
      success: true,
      possuiOrtodontistaAnterior: false,
      message: "Não foi encontrado agendamento ortodôntico anterior para esta carteirinha.",
      ortodontista: null,
      clinica: null,
      raw: json,
    });
  } catch (error: any) {
    return Response.json(
      {
        success: false,
        message: "Erro ao buscar último ortodontista",
        detalhe: error instanceof Error ? error.message : "Erro desconhecido",
      },
      { status: 500 }
    );
  }
}
