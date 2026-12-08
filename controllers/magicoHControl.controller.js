const mongoose = require('mongoose');
const CreditoMagico = require('../models/CreditoMagico');
const Grupo = require('../models/Grupo');
const { logError } = require('../utils/loggers');

/**
 * Formatea un número como moneda sin signo de pesos (ej. 375.00 o 6,000.00)
 */
function formatoMoneda(valor) {
    const num = Number(valor) || 0;
    return num.toLocaleString('en-US', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2
    });
}

/**
 * Formatea una fecha a DD/MM/YYYY en UTC
 */
function formatearFechaDDMMYYYY(fecha) {
    if (!fecha) return '';
    const d = new Date(fecha);
    if (isNaN(d.getTime())) return '';
    const dia = String(d.getUTCDate()).padStart(2, '0');
    const mes = String(d.getUTCMonth() + 1).padStart(2, '0');
    const anio = d.getUTCFullYear();
    return `${dia}/${mes}/${anio}`;
}

/**
 * Formatea una fecha a DD/MM en UTC
 */
function formatearFechaDDMM(fecha) {
    if (!fecha) return '';
    const d = new Date(fecha);
    if (isNaN(d.getTime())) return '';
    const dia = String(d.getUTCDate()).padStart(2, '0');
    const mes = String(d.getUTCMonth() + 1).padStart(2, '0');
    return `${dia}/${mes}`;
}

/**
 * Obtiene las siglas de método(s) de pago igual que hcontrol.controller.js
 */
function obtenerSiglaMetodosPago(p) {
    if (!p) return 'E';
    const siglas = [];
    const agregar = (sigla) => {
        if (!siglas.includes(sigla)) siglas.push(sigla);
    };

    if ((Number(p.efectivoCredito) || 0) > 0) agregar('E');
    if ((Number(p.transferenciaCredito) || 0) > 0) agregar('T');
    if ((Number(p.depositoCredito) || 0) > 0) agregar('D');
    if ((Number(p.tarjetaCredito) || 0) > 0) agregar('TJ');

    if (siglas.length === 0) {
        const met = String(p.metodoPago || 'EFECTIVO').trim().toUpperCase();
        switch (met) {
            case 'EFECTIVO':
            case 'E':
                agregar('E');
                break;
            case 'TRANSFERENCIA':
            case 'T':
                agregar('T');
                break;
            case 'DEPOSITO':
            case 'DEPÓSITO':
            case 'D':
                agregar('D');
                break;
            case 'TARJETA':
            case 'TJ':
                agregar('TJ');
                break;
            case 'MIXTO':
            case 'MIX':
                agregar('MIX');
                break;
            default:
                agregar(met.length <= 3 ? met : met.slice(0, 3));
                break;
        }
    }

    return siglas.join('/');
}

/**
 * Genera la Hoja de Control de Mágicos en HTML para visualización directa en vista previa
 * GET /api/magicos/hoja-control/:grupoId
 */
exports.generarHojaControlMagicos = async (req, res) => {
    try {
        const { grupoId } = req.params;
        const incluirLiquidados = req.query.incluirLiquidados === 'true';
        const tipoHoja = (req.query.tipo || 'llena').toLowerCase(); // 'llena' o 'vacia'
        const modo = (req.query.modo || 'preview').toLowerCase(); // 'preview' o 'imprimir'
        const esModoImprimir = modo === 'imprimir';

        if (!mongoose.Types.ObjectId.isValid(grupoId)) {
            return res.status(400).send(`
                <html>
                <body style="font-family: Arial, sans-serif; padding: 30px; text-align: center; color: #b91c1c;">
                    <h2>ID de grupo inválido</h2>
                </body>
                </html>
            `);
        }

        const grupo = await Grupo.findById(grupoId)
            .populate('asesor', 'nombre username')
            .populate('coordinacion', 'nombre municipio')
            .lean();

        if (!grupo) {
            return res.status(404).send(`
                <html>
                <body style="font-family: Arial, sans-serif; padding: 30px; text-align: center; color: #b91c1c;">
                    <h2>Grupo no encontrado</h2>
                </body>
                </html>
            `);
        }

        const filtroEstado = incluirLiquidados ? { $ne: 'Cancelado' } : 'Activo';

        const creditos = await CreditoMagico.find({
            grupo: grupoId,
            estado: filtroEstado
        })
            .populate('miembro', 'nombre apellidos rol')
            .populate('asesor', 'nombre username')
            .sort({ createdAt: 1 })
            .lean();

        if (!creditos || creditos.length === 0) {
            return res.status(200).send(`
                <!DOCTYPE html>
                <html lang="es">
                <head>
                    <meta charset="UTF-8">
                    <meta name="viewport" content="width=device-width, initial-scale=1.0">
                    <title>Hoja de Control Mágicos - Sin Créditos</title>
                    <style>
                        body { font-family: Arial, sans-serif; padding: 40px; text-align: center; color: #475569; }
                        .card { border: 1px solid #cbd5e1; border-radius: 12px; padding: 30px; display: inline-block; max-width: 500px; }
                        h2 { color: #1e293b; margin-top: 0; }
                    </style>
                </head>
                <body>
                    <div class="card">
                        <h2>HOJA DE CONTROL MÁGICOS</h2>
                        <p><strong>Grupo:</strong> ${grupo.nombre || 'S/N'}</p>
                        <p>No se encontraron créditos mágicos ${incluirLiquidados ? 'registrados' : 'activos'} para este grupo.</p>
                    </div>
                </body>
                </html>
            `);
        }

        const logoUrl = "https://static.wixstatic.com/media/0bf950_155f8cd81f6d4fe5ac3419b8e0397b40~mv2.png/v1/crop/x_0,y_260,w_6000,h_2480/fill/w_508,h_210,al_c,q_85,usm_0.66_1.00_0.01,enc_avif,quality_auto/LOGO%20SIN%20FONDO%20OFICIAL.png";

        const nombreGrupo = (grupo.nombre || 'GRUPO').toUpperCase();
        const responsableNombre = (
            grupo.asesor?.nombre ||
            grupo.asesor?.username ||
            creditos[0]?.asesor?.nombre ||
            creditos[0]?.asesor?.username ||
            ''
        ).toUpperCase();

        // Construir cada tabla por miembro
        let tablasMiembrosHtml = '';

        creditos.forEach((c) => {
            const nombreCliente = (
                c.miembro ? `${c.miembro.nombre || ''} ${c.miembro.apellidos || ''}` : 'INTEGRANTE'
            ).trim().toUpperCase();

            const semanasTotal = Number(c.semanas) || 16;
            const pagoSemanal = Number(c.pagoPactado) || 0;
            const saldoInicial = Number(c.saldoTotal) || (pagoSemanal * semanasTotal);

            // Generar fechas semanales desfasadas para este miembro
            const baseFecha = c.fechaPrimerPago ? new Date(c.fechaPrimerPago) : new Date();
            const calendarioFechas = [];
            const calendarioFechasUtc = [];
            for (let sem = 1; sem <= semanasTotal; sem++) {
                const d = new Date(baseFecha);
                d.setUTCDate(d.getUTCDate() + (sem - 1) * 7);
                calendarioFechas.push(formatearFechaDDMMYYYY(d));
                calendarioFechasUtc.push(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
            }

            // Construir encabezados SEM 1 ... SEM 16
            let thSemanasHtml = '';
            for (let sem = 1; sem <= semanasTotal; sem++) {
                thSemanasHtml += `<th class="th-sem">SEM ${sem}</th>`;
            }

            // Construir fechas bajo SEM 1 ... SEM 16
            let thFechasHtml = '';
            for (let sem = 0; sem < semanasTotal; sem++) {
                thFechasHtml += `<th class="th-fecha">${calendarioFechas[sem]}</th>`;
            }

            // Fila 3: PAGO SEMANAL (Sem 1 tiene $pagoSemanal, resto según pagos o celdas para registrar)
            let celdasPagosHtml = '';
            const pagosExistentes = Array.isArray(c.pagos) ? c.pagos : [];

            let saldoAcumulado = saldoInicial;
            const saldosSemanales = [];

            for (let sem = 1; sem <= semanasTotal; sem++) {
                const pagosDeSemana = pagosExistentes
                    .filter(p => Number(p.numeroPago) === sem)
                    .sort((a, b) => new Date(a.fechaPago || 0).getTime() - new Date(b.fechaPago || 0).getTime());
                const totalPagadoSem = pagosDeSemana.reduce((sum, p) => sum + (Number(p.montoPagado) || 0), 0);
                const fechaProgramadaUtc = calendarioFechasUtc[sem - 1];

                if (tipoHoja === 'vacia') {
                    celdasPagosHtml += `<td class="td-grid">&nbsp;</td>`;
                    saldosSemanales.push('&nbsp;');
                } else {
                    // Formato para consulta/seguimiento con avance de pagos y colores (atraso rojo, corriente/adelanto azul)
                    if (totalPagadoSem > 0) {
                        const ultimoPagoSem = pagosDeSemana[pagosDeSemana.length - 1];
                        const fechaFormato = formatearFechaDDMM(ultimoPagoSem?.fechaPago);
                        const itemsConMonto = pagosDeSemana.filter(p => (Number(p.montoPagado) || 0) > 0);
                        const fontSize = itemsConMonto.length > 1 ? '7.5px' : '8.5px';
                        const siglaFontSize = itemsConMonto.length > 1 ? '6px' : '6.5px';

                        const lineasSpan = itemsConMonto.map((p) => {
                            const montoP = Number(p.montoPagado) || 0;
                            let colorP = '#2563eb'; // Azul: al corriente o adelanto

                            if (p.esAtraso === true) {
                                colorP = '#b91c1c'; // Rojo: atraso
                            } else if (p.esAdelanto === true) {
                                colorP = '#2563eb'; // Azul: adelanto
                            } else if (p.fechaPago && fechaProgramadaUtc) {
                                const dPago = new Date(p.fechaPago);
                                if (!isNaN(dPago.getTime())) {
                                    const fPagoUtc = Date.UTC(dPago.getUTCFullYear(), dPago.getUTCMonth(), dPago.getUTCDate());
                                    if (fPagoUtc > fechaProgramadaUtc) {
                                        colorP = '#b91c1c'; // Rojo: pagado después de la fecha programada
                                    }
                                }
                            }

                            const siglaMetodo = obtenerSiglaMetodosPago(p);
                            return `<div style="display: flex; flex-direction: column; align-items: center; margin-top: 1px;">
                                        <span style="font-weight: bold; font-size: ${fontSize}; color: ${colorP}; line-height: 1.1;">$${formatoMoneda(montoP)}</span>
                                        <span style="font-size: ${siglaFontSize}; font-weight: bold; color: #475569; line-height: 1;">(${siglaMetodo})</span>
                                    </div>`;
                        }).join('');

                        const fechaSpan = fechaFormato
                            ? `<span style="font-size: 6.5px; color: #666; margin-bottom: 1px;">${fechaFormato}</span>`
                            : '';

                        celdasPagosHtml += `<td class="td-monto td-pagado">
                            <div style="display: flex; flex-direction: column; align-items: center; justify-content: center;">
                                ${fechaSpan}
                                ${lineasSpan}
                            </div>
                        </td>`;
                        saldoAcumulado = Math.max(0, saldoAcumulado - totalPagadoSem);
                        saldosSemanales.push(`$${formatoMoneda(saldoAcumulado)}`);
                    } else {
                        celdasPagosHtml += `<td class="td-grid">&nbsp;</td>`;
                        saldosSemanales.push('&nbsp;');
                    }
                }
            }

            // Fila 4: celdas de saldo semanal bajo cada SEM 1 ... SEM 16
            let celdasSaldosHtml = '';
            for (let sem = 0; sem < semanasTotal; sem++) {
                const valSaldo = saldosSemanales[sem] || '&nbsp;';
                if (valSaldo !== '&nbsp;') {
                    celdasSaldosHtml += `<td class="td-monto td-saldo-val">${valSaldo}</td>`;
                } else {
                    celdasSaldosHtml += `<td class="td-grid">&nbsp;</td>`;
                }
            }

            // Saldo final calculado con pagos reales
            const totalPagadoCredito = pagosExistentes.reduce((sum, p) => sum + (Number(p.montoPagado) || 0), 0);
            const saldoFinalCalculado = Math.max(0, saldoInicial - totalPagadoCredito);
            let saldoFinalTexto = '&nbsp;';
            if (tipoHoja !== 'vacia') {
                if (c.estado === 'Liquidado' || saldoFinalCalculado <= 0) {
                    saldoFinalTexto = '$0.00';
                } else {
                    saldoFinalTexto = `$${formatoMoneda(saldoFinalCalculado)}`;
                }
            }

            const colSemWidth = +(70.4 / semanasTotal).toFixed(2);
            let colsSemanasHtml = '';
            for (let sem = 0; sem < semanasTotal; sem++) {
                colsSemanasHtml += `<col style="width: ${colSemWidth}%;">`;
            }

            tablasMiembrosHtml += `
            <div class="bloque-tabla-miembro">
                <table class="tabla-magico">
                    <colgroup>
                        <col style="width: 12.5%;">
                        <col style="width: 6%;">
                        <col style="width: 6.3%;">
                        ${colsSemanasHtml}
                        <col style="width: 4.8%;">
                    </colgroup>
                    <thead>
                        <tr>
                            <th class="th-cliente" colspan="2" rowspan="2">NOMBRE DEL CLIENTE</th>
                            <th class="th-semana-label">SEMANA</th>
                            ${thSemanasHtml}
                            <th class="th-saldo-final" rowspan="2">SALDO<br>FINAL</th>
                        </tr>
                        <tr>
                            <th class="th-fecha-label">FECHA</th>
                            ${thFechasHtml}
                        </tr>
                    </thead>
                    <tbody>
                        <tr>
                            <td class="td-cliente">${nombreCliente}</td>
                            <td class="td-pago-label">PAGO<br>SEMANAL</td>
                            <td class="td-monto td-pago-semanal-valor">$${formatoMoneda(pagoSemanal)}</td>
                            ${celdasPagosHtml}
                            <td class="td-grid td-sf-val">${saldoFinalTexto}</td>
                        </tr>
                        <tr>
                            <td class="td-saldo-label" colspan="2">SALDO INICIAL</td>
                            <td class="td-monto td-saldo-inicial-valor">$${formatoMoneda(saldoInicial)}</td>
                            ${celdasSaldosHtml}
                            <td class="td-grid td-sf-val">&nbsp;</td>
                        </tr>
                    </tbody>
                </table>
            </div>
            `;
        });

        const htmlCompleto = `
        <!DOCTYPE html>
        <html lang="es">
        <head>
            <meta charset="UTF-8">
            <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=5.0, user-scalable=yes">
            <title>Hoja de Control Mágicos - ${nombreGrupo}</title>
            <style>
                @page {
                    size: landscape;
                    margin: 8mm 6mm;
                }
                * {
                    box-sizing: border-box;
                    -webkit-print-color-adjust: exact;
                    print-color-adjust: exact;
                }
                body {
                    margin: 0;
                    padding: 10px;
                    font-family: Arial, Helvetica, sans-serif;
                    background-color: #e2e8f0;
                    color: #000000;
                    font-size: 10px;
                }

                /* Barra superior de herramientas (fuera del zoom para mantener tamaño táctil) */
                .barra-acciones {
                    display: flex;
                    justify-content: space-between;
                    align-items: center;
                    flex-wrap: wrap;
                    gap: 8px;
                    background: #ffffff;
                    border: 1px solid #cbd5e1;
                    padding: 8px 14px;
                    border-radius: 8px;
                    margin: 0 auto 10px auto;
                    max-width: 1120px;
                    box-shadow: 0 1px 3px rgba(0, 0, 0, 0.06);
                }
                .barra-acciones .titulo-barra {
                    font-size: 12px;
                    font-weight: bold;
                    color: #334155;
                }
                .acciones-botones {
                    display: flex;
                    align-items: center;
                    gap: 8px;
                }
                .btn-accion {
                    background-color: #7c3aed;
                    color: #ffffff;
                    border: none;
                    border-radius: 6px;
                    padding: 6px 14px;
                    font-size: 11px;
                    font-weight: bold;
                    cursor: pointer;
                    display: inline-flex;
                    align-items: center;
                    justify-content: center;
                    gap: 6px;
                    transition: background-color 0.15s ease;
                }
                .btn-accion:hover {
                    background-color: #6d28d9;
                }
                .btn-secundario {
                    background-color: #ffffff;
                    color: #475569;
                    border: 1px solid #cbd5e1;
                }
                .btn-secundario:hover {
                    background-color: #f1f5f9;
                }

                /* Lienzo fijo tipo hoja física que se escala automáticamente en móvil */
                #hoja-impresion {
                    width: 1120px;
                    background-color: #ffffff;
                    padding: 16px 20px;
                    margin: 0 auto;
                    box-shadow: 0 2px 8px rgba(0, 0, 0, 0.12);
                    transform-origin: top left;
                }

                /* Encabezado superior del documento */
                .header-hoja {
                    display: flex;
                    align-items: center;
                    justify-content: space-between;
                    position: relative;
                    margin-bottom: 8px;
                }
                .logo-container {
                    width: 200px;
                    text-align: left;
                }
                .logo-container img {
                    height: 38px;
                    max-width: 190px;
                    object-fit: contain;
                }
                .titulo-hoja-container {
                    flex: 1;
                    text-align: center;
                }
                .titulo-hoja {
                    margin: 0;
                    font-size: 16px;
                    font-weight: 900;
                    letter-spacing: 0.5px;
                    text-transform: uppercase;
                }
                .spacer-derecha {
                    width: 200px;
                }

                /* Datos del Grupo y Responsable */
                .datos-grupo {
                    margin-bottom: 10px;
                    font-size: 11px;
                    font-weight: bold;
                    line-height: 1.5;
                }
                .fila-dato {
                    display: flex;
                    align-items: baseline;
                }
                .label-dato {
                    display: inline-block;
                    width: 115px;
                    font-weight: 900;
                }
                .valor-dato {
                    font-weight: bold;
                    text-transform: uppercase;
                }

                /* Estructura de las tablas */
                .bloque-tabla-miembro {
                    margin-bottom: 12px;
                    page-break-inside: avoid;
                }
                table.tabla-magico {
                    width: 100%;
                    border-collapse: collapse;
                    table-layout: fixed;
                    border: 1.5px solid #000000;
                }
                table.tabla-magico th,
                table.tabla-magico td {
                    border: 1px solid #000000;
                    text-align: center;
                    vertical-align: middle;
                    padding: 3px 1px;
                }

                /* Columnas */
                .th-cliente,
                .td-cliente,
                .td-saldo-label {
                    font-size: 10px;
                    font-weight: bold;
                    text-transform: uppercase;
                    padding: 4px 5px;
                    line-height: 1.15;
                }
                .td-cliente {
                    text-align: center;
                }
                .th-semana-label,
                .th-fecha-label,
                .td-pago-label,
                .td-pago-semanal-valor,
                .td-saldo-inicial-valor {
                    font-size: 8.5px;
                    font-weight: bold;
                    line-height: 1.1;
                    text-align: center;
                }
                .td-pago-semanal-valor,
                .td-saldo-inicial-valor {
                    font-size: 9.5px;
                }
                .td-saldo-label {
                    font-size: 9.5px;
                    font-weight: bold;
                    text-align: center;
                    letter-spacing: 0.5px;
                }

                .th-sem {
                    font-size: 8.5px;
                    font-weight: bold;
                    background-color: #ffffff;
                }
                .th-fecha {
                    font-size: 7.5px;
                    font-weight: normal;
                    white-space: nowrap;
                    background-color: #ffffff;
                }

                .td-monto {
                    font-size: 9.5px;
                    font-weight: bold;
                    font-family: Arial, sans-serif;
                }
                .td-pagado {
                    color: #000000;
                }
                .td-saldo-val {
                    color: #000000;
                }
                .td-grid {
                    background-color: #ffffff;
                }

                .th-saldo-final {
                    width: 4.8%;
                    font-size: 8.5px;
                    font-weight: bold;
                    line-height: 1.1;
                }
                .td-sf-val {
                    font-size: 9.5px;
                    font-weight: bold;
                }

                @media screen and (max-width: 640px) {
                    body {
                        padding: 6px;
                    }
                    .barra-acciones {
                        padding: 8px 10px;
                    }
                    .acciones-botones {
                        width: 100%;
                    }
                    .btn-accion {
                        flex: 1;
                    }
                }

                @media print {
                    .barra-acciones {
                        display: none !important;
                    }
                    body {
                        background-color: #ffffff;
                        padding: 0;
                    }
                    #hoja-impresion {
                        width: 100% !important;
                        zoom: 1 !important;
                        padding: 0;
                        box-shadow: none;
                    }
                    .bloque-tabla-miembro {
                        page-break-inside: avoid;
                    }
                }
            </style>
        </head>
        <body>

            <div class="barra-acciones">
                <span class="titulo-barra">${esModoImprimir ? 'Imprimir' : 'Vista Previa'} (${tipoHoja === 'vacia' ? 'Hoja Vacía' : 'Hoja Llena'}) - Hoja de Control Mágicos: <strong>${nombreGrupo}</strong></span>
                <div class="acciones-botones">
                    ${esModoImprimir ? `
                    <button type="button" class="btn-accion" onclick="window.print()">
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                            <polyline points="6 9 6 2 18 2 18 9"></polyline>
                            <path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"></path>
                            <rect x="6" y="14" width="12" height="8"></rect>
                        </svg>
                        Imprimir / Guardar PDF
                    </button>
                    ` : ''}
                    <button type="button" class="btn-accion btn-secundario" onclick="window.close()">Cerrar</button>
                </div>
            </div>

            <div id="hoja-impresion">
                <div class="header-hoja">
                    <div class="logo-container">
                        <img src="${logoUrl}" alt="Vamos a Mejorar">
                    </div>
                    <div class="titulo-hoja-container">
                        <h1 class="titulo-hoja">HOJA DE CONTROL MÁGICOS</h1>
                    </div>
                    <div class="spacer-derecha"></div>
                </div>

                <div class="datos-grupo">
                    <div class="fila-dato">
                        <span class="label-dato">GRUPO:</span>
                        <span class="valor-dato">${nombreGrupo}</span>
                    </div>
                    <div class="fila-dato">
                        <span class="label-dato">RESPONSABLE:</span>
                        <span class="valor-dato">${responsableNombre}</span>
                    </div>
                </div>

                ${tablasMiembrosHtml}
            </div>

            <script>
                function ajustarZoomHoja() {
                    const hoja = document.getElementById('hoja-impresion');
                    if (!hoja) return;

                    const paddingHorizontal = window.innerWidth <= 640 ? 12 : 20;
                    const anchoDisponible = window.innerWidth - paddingHorizontal;
                    const anchoDiseno = 1120;

                    if (anchoDisponible < anchoDiseno) {
                        hoja.style.zoom = anchoDisponible / anchoDiseno;
                    } else {
                        hoja.style.zoom = 1;
                    }
                }

                window.addEventListener('DOMContentLoaded', ajustarZoomHoja);
                window.addEventListener('load', ajustarZoomHoja);
                window.addEventListener('resize', ajustarZoomHoja);
            </script>

            ${esModoImprimir ? `
            <script>
                window.addEventListener('load', function () {
                    setTimeout(function () {
                        window.print();
                    }, 250);
                });
            </script>
            ` : ''}

        </body>
        </html>
        `;

        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        return res.send(htmlCompleto);

    } catch (error) {
        logError(req, 'GENERAR_HOJA_MAGICOS_ERROR', error, { grupoId: req.params.grupoId });
        console.error('Error generando hoja de control mágicos:', error);
        return res.status(500).send(`
            <!DOCTYPE html>
            <html lang="es">
            <head>
                <meta charset="UTF-8">
                <meta name="viewport" content="width=device-width, initial-scale=1.0">
                <title>Error</title>
                <style>body { font-family: Arial, sans-serif; padding: 30px; text-align: center; color: #dc2626; }</style>
            </head>
            <body>
                <h2>Error al generar la Hoja de Control Mágicos</h2>
                <p>${error.message}</p>
            </body>
            </html>
        `);
    }
};