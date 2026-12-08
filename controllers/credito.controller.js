const Credito = require('../models/Credito');
const Miembro = require('../models/Miembro');
const Grupo = require('../models/Grupo');
const Cliente = require('../models/Cliente');
const { logAccion, logWarn, logError } = require('../utils/loggers');
const { normalizarRol, extraerIdStr, obtenerCoordinacionId, getAsesoresDeCoordinacion, buildFiltroCoordinacion } = require('../helpers/coordinacionHelper');
const { obtenerDiaSemana } = require('../helpers/fechas');

/**
 * Verifica que el usuario autenticado tenga permiso para operar sobre un crédito.
 * - admin / master / superadmin: acceso total.
 * - asesor: solo créditos de sus propios grupos o clientes individuales.
 * - coordinador: solo créditos de su coordinación.
 */
async function verificarPermisoSobreCredito(req, credito) {
    if (!req.user) {
        return { permitido: false, status: 401, msg: 'No autenticado' };
    }
    const role = normalizarRol(req.user.role);
    if (['admin', 'master', 'superadmin'].includes(role)) {
        return { permitido: true };
    }

    let grupoDoc = null;
    let clienteDoc = null;

    if (credito.miembro) {
        const mId = extraerIdStr(credito.miembro);
        const miembroDoc = await Miembro.findById(mId).select('grupo').lean();
        if (miembroDoc?.grupo) {
            grupoDoc = await Grupo.findById(miembroDoc.grupo).select('asesor coordinacion nombre').lean();
        }
    }
    if (!grupoDoc && credito.cliente) {
        const cId = extraerIdStr(credito.cliente);
        clienteDoc = await Cliente.findById(cId).select('asesor coordinacion nombre').lean();
    }

    const entidad = grupoDoc || clienteDoc;
    const asesorId = extraerIdStr(entidad?.asesor);
    const grupoId = grupoDoc ? String(grupoDoc._id) : null;

    if (role === 'asesor') {
        if (!entidad || !asesorId || asesorId !== String(req.user.id)) {
            return {
                permitido: false,
                status: 403,
                msg: 'No tienes permiso para operar sobre este crédito porque pertenece a otro asesor'
            };
        }
        return { permitido: true, grupoId };
    }

    if (role === 'coordinador') {
        const coordId = await obtenerCoordinacionId(req.user);
        const userCoordStr = extraerIdStr(coordId);
        const entCoordStr = extraerIdStr(entidad?.coordinacion);
        let pertenece = !userCoordStr || (entCoordStr && entCoordStr === userCoordStr) || (asesorId && asesorId === String(req.user.id));

        if (!pertenece && asesorId && userCoordStr) {
            const asesoresCoord = await getAsesoresDeCoordinacion(userCoordStr, req.user.id);
            pertenece = asesoresCoord.some(id => String(id) === asesorId);
        }
        if (!pertenece) {
            return {
                permitido: false,
                status: 403,
                msg: 'Este crédito pertenece a otra coordinación'
            };
        }
        return { permitido: true, grupoId };
    }

    return { permitido: false, status: 403, msg: 'Rol sin permisos para esta operación' };
}

/** 
 * CRUD DE CREDITOS
 */
// CREATE
exports.crearCredito = async (req, res) => {
    try {
        const {
            miembro,
            cliente,
            ciclo,
            tipoCredito,
            pagoPactado,
            semanas,
            garantia,
            ahorro,
            fechaPrimerPago,
            tasaInteres,
            montoSolicitado,
            porcentajeGarantia,
            equivalenciaMeses,
            plazoMeses,
            frecuenciaPago
        } = req.body;

        const porc = (porcentajeGarantia !== undefined && !isNaN(Number(porcentajeGarantia)))
            ? Number(porcentajeGarantia)
            : 10;
        const montoNum = (montoSolicitado !== undefined && !isNaN(Number(montoSolicitado)))
            ? Number(montoSolicitado)
            : 0;

        let garantiaCalculada;
        if (garantia !== undefined && garantia !== null && garantia !== '' && !isNaN(Number(garantia))) {
            garantiaCalculada = Number(garantia);
        } else {
            garantiaCalculada = montoNum * (porc / 100);
        }

        if (isNaN(garantiaCalculada)) {
            garantiaCalculada = 0;
        }

        // --- VALIDACIÓN LÓGICA DE TIPO DE CLIENTE ---
        if (tipoCredito === 'Individual') {
            if (!cliente) {
                logWarn(req, 'CREAR_CREDITO_VALIDACION_FALLIDA', 'Crédito Individual requiere cliente', { body: req.body });
                return res.status(400).json({ ok: false, msg: 'Para un crédito Individual debe seleccionar un Cliente' });
            }
            req.body.miembro = null;
        } else {
            // Si es CC, R o 8S (Grupales)
            if (!miembro) {
                logWarn(req, 'CREAR_CREDITO_VALIDACION_FALLIDA', 'Crédito Grupal requiere miembro', { body: req.body });
                return res.status(400).json({ ok: false, msg: 'Para este tipo de crédito debe seleccionar un Miembro del grupo' });
            }
            req.body.cliente = null;
        }

        // Validar semanas: Si es 8S siempre son 8 semanas prioritariamente
        // let numSemanas = 16;
        // if (tipoCredito === '8S') {
        //     numSemanas = 8;
        // } else if (semanas && Number(semanas) > 0) {
        //     numSemanas = Number(semanas);
        // } else if (tipoCredito === 'R') {
        //     numSemanas = 16;
        // }
        // Validar semanas
        let numSemanas = 16;
        if (tipoCredito === '8S') {
            numSemanas = 8;
        } else if (semanas && Number(semanas) > 0) {
            numSemanas = Number(semanas);
        } else if (tipoCredito === 'R' || tipoCredito === '16S' || tipoCredito === 'CC') {
            numSemanas = 16;
        }

        // Equivalencia de meses tomada directamente del frontend (o por defecto 4)
        const meses = equivalenciaMeses !== undefined
            ? Number(equivalenciaMeses)
            : (plazoMeses !== undefined ? Number(plazoMeses) : 4);

        // Frecuencia de pago: tomar la enviada o deducir si son 8 semanas en 4 meses (Bisemanal)
        let frecFinal = frecuenciaPago;
        if (!frecFinal) {
            if (numSemanas === 8 && meses === 4) {
                frecFinal = 'Bisemanal';
            } else if (meses > 0 && (numSemanas / meses) <= 2.5 && numSemanas < 16) {
                frecFinal = 'Bisemanal';
            } else {
                frecFinal = 'Semanal';
            }
        }

        // Ajuste de garantía solo si efectivamente son 8 semanas y no se especificó garantía fija
        if ((garantia === undefined || garantia === null || garantia === '' || isNaN(Number(garantia))) && (tipoCredito === '8S' || numSemanas === 8)) {
            garantiaCalculada = garantiaCalculada * 2;
        }

        if (isNaN(garantiaCalculada)) {
            garantiaCalculada = 0;
        }

        // Respetar el pagoPactado enviado por el usuario; solo calcular si no viene en el body
        let pagoPactadoCalc = (req.body.pagoPactado !== undefined && req.body.pagoPactado !== null && req.body.pagoPactado !== '')
            ? Number(req.body.pagoPactado)
            : null;

        if (!pagoPactadoCalc) {
            const tasa = tasaInteres || 0;
            const totalConInteres = montoSolicitado * (1 + (tasa * meses / 100));
            pagoPactadoCalc = Math.ceil(totalConInteres / numSemanas);
        } else if (tipoCredito === '8S' || numSemanas === 8) {
            // Si el pactado recibido es el de 16 semanas (ej. 900), para 8S debe ser el doble (1800)
            if ((pagoPactadoCalc * 8) < montoSolicitado) {
                pagoPactadoCalc = pagoPactadoCalc * 2;
            }
        }

        const saldoTotalCalc = tipoCredito === 'Individual' && req.body.saldoTotal
            ? req.body.saldoTotal
            : (pagoPactadoCalc * numSemanas);

        const query = {
            ciclo,
            tipoCredito
        };

        if (tipoCredito === 'Individual') {
            query.cliente = cliente;
        } else {
            query.miembro = miembro;
        }

        const rawEstadoGrupo = req.body.estadoGrupo ? String(req.body.estadoGrupo).trim().toUpperCase().replace(/\./g, '') : '';
        const estadoGrupoFinal = ['CC', 'R', '8S'].includes(rawEstadoGrupo)
            ? rawEstadoGrupo
            : (['CC', 'R', '8S'].includes(tipoCredito) ? tipoCredito : undefined);

        const dataToSave = {
            cliente: tipoCredito === 'Individual' ? cliente : null,
            semanas: numSemanas,
            pagoPactado: pagoPactadoCalc,
            saldoTotal: saldoTotalCalc,
            saldoPendiente: saldoTotalCalc,
            garantia: Number(garantiaCalculada) || 0,
            tasaInteres,
            montoSolicitado,
            ahorro: {
                montoTotal: ahorro || 0,
                pagosAhorro: []
            },
            fechaPrimerPago,
            frecuenciaPago: frecFinal,
            garantiaPredial: req.body.garantiaPredial || '',
            equivalenciaMeses: meses,
            grupoOpcional: req.body.grupoOpcional || '',
            ...(estadoGrupoFinal ? { estadoGrupo: estadoGrupoFinal } : {}),
            esRefill: Boolean(req.body.esRefill === true || req.body.esRefill === 'true' || tipoCredito === 'R' || estadoGrupoFinal === 'R'),
            semanaActual: req.body.semanaActual || calcularSemanaActual(fechaPrimerPago, frecFinal)
        };

        if (tipoCredito !== 'Individual') {
            dataToSave.miembro = miembro;
        }

        const updateDoc = {
            $set: dataToSave
        };

        if (tipoCredito === 'Individual') {
            const mongoose = require('mongoose');
            updateDoc.$setOnInsert = {
                miembro: new mongoose.Types.ObjectId()
            };
        }

        const creditoGuardado = await Credito.findOneAndUpdate(
            query,
            updateDoc,
            { upsert: true, new: true, runValidators: true }
        );

        if (fechaPrimerPago) {
            const diaDetectado = obtenerDiaSemana(fechaPrimerPago);
            if (diaDetectado) {
                if (tipoCredito === 'Individual' && cliente) {
                    await Cliente.findByIdAndUpdate(cliente, { diaPago: diaDetectado, diaVisita: diaDetectado });
                } else if (miembro) {
                    const miembroDoc = await Miembro.findById(miembro).select('grupo').lean();
                    if (miembroDoc && miembroDoc.grupo) {
                        await Grupo.findByIdAndUpdate(miembroDoc.grupo, { diaVisita: diaDetectado, diaPago: diaDetectado });
                    }
                }
            }
        }

        logAccion(req, 'GUARDAR_CREDITO', {
            descripcion: `Crédito ${tipoCredito} (Ciclo ${ciclo}) guardado/actualizado para ${tipoCredito === 'Individual' ? 'Cliente ' + cliente : 'Miembro ' + miembro} - Monto: $${montoSolicitado}`,
            datos: { tipoCredito, ciclo, miembro, cliente, montoSolicitado, pagoPactado: pagoPactadoCalc, saldoTotal: saldoTotalCalc },
            resultado: { creditoId: creditoGuardado._id, estado: creditoGuardado.estado, saldoPendiente: creditoGuardado.saldoPendiente }
        });

        res.status(201).json({
            ok: true,
            credito: creditoGuardado
        });

    } catch (error) {
        logError(req, 'CREAR_CREDITO_ERROR', error, { body: req.body });
        res.status(500).json({
            ok: false,
            msg: 'Error al crear o actualizar crédito',
            error: error.message
        });
    }
};

// READ ALL
exports.obtenerCreditos = async (req, res) => {
    try {
        let query = {};
        const mongoose = require('mongoose');
        let user = req.user;

        if (!user && req.headers?.authorization) {
            const jwt = require('jsonwebtoken');
            const token = req.headers.authorization.split(' ')[1];
            try {
                user = jwt.verify(token, process.env.JWT_SECRET || 'VAM2026#00');
            } catch (e) { }
        }

        // 1. Filtrado estricto por rol primero (un asesor NUNCA puede saltarse su ámbito con query params)
        const role = normalizarRol(user?.role);
        let filtroEntidad = null;
        if (req.query.cliente || req.query.miembro) {
            const entidadId = req.query.cliente || req.query.miembro;
            const idObj = mongoose.Types.ObjectId.isValid(entidadId) ? new mongoose.Types.ObjectId(entidadId) : entidadId;
            filtroEntidad = {
                $or: [
                    { cliente: entidadId },
                    { cliente: idObj },
                    { miembro: entidadId },
                    { miembro: idObj }
                ]
            };
        }

        if (role === 'asesor') {
            const userId = user.id;
            const asesorIdObj = mongoose.Types.ObjectId.isValid(userId) ? new mongoose.Types.ObjectId(userId) : userId;

            const [gruposAsesor, clientesAsesor] = await Promise.all([
                Grupo.find({
                    $or: [
                        { asesor: userId },
                        ...(mongoose.Types.ObjectId.isValid(userId) ? [{ asesor: asesorIdObj }] : [])
                    ]
                }).select('_id').lean(),
                Cliente.find({
                    $or: [
                        { asesor: userId },
                        ...(mongoose.Types.ObjectId.isValid(userId) ? [{ asesor: asesorIdObj }] : [])
                    ]
                }).select('_id').lean()
            ]);

            const grupoIds = gruposAsesor.map(g => g._id);
            const miembros = await Miembro.find({ grupo: { $in: grupoIds } }).select('_id').lean();
            const miembroIds = miembros.map(m => m._id);
            const clienteIds = clientesAsesor.map(c => c._id);

            const filtroAsesor = {
                $or: [
                    { miembro: { $in: miembroIds } },
                    { cliente: { $in: clienteIds } }
                ]
            };
            query = filtroEntidad ? { $and: [filtroAsesor, filtroEntidad] } : filtroAsesor;
        } else if (role === 'coordinador') {
            const coordId = await obtenerCoordinacionId(user);
            const filtroGrupos = await buildFiltroCoordinacion(coordId, req.query.asesor, user.id);
            const filtroClientes = await buildFiltroCoordinacion(coordId, req.query.asesor, user.id);

            const [gruposCoord, clientesCoord] = await Promise.all([
                Grupo.find(filtroGrupos).select('_id').lean(),
                Cliente.find(filtroClientes).select('_id').lean()
            ]);

            const grupoIds = gruposCoord.map(g => g._id);
            const miembros = await Miembro.find({ grupo: { $in: grupoIds } }).select('_id').lean();
            const miembroIds = miembros.map(m => m._id);
            const clienteIds = clientesCoord.map(c => c._id);

            const filtroCoord = {
                $or: [
                    { miembro: { $in: miembroIds } },
                    { cliente: { $in: clienteIds } }
                ]
            };
            query = filtroEntidad ? { $and: [filtroCoord, filtroEntidad] } : filtroCoord;
        } else if (filtroEntidad) {
            query = filtroEntidad;
        } else if (req.query.tipoCredito === 'Individual') {
            if (req.query.asesor && req.query.asesor !== 'todos') {
                const aId = req.query.asesor;
                const clientesAsesor = await Cliente.find({ asesor: aId }).select('_id').lean();
                query = { cliente: { $in: clientesAsesor.map(c => c._id) }, tipoCredito: 'Individual' };
            } else if (user && user.role && user.role.toLowerCase() === 'asesor') {
                const clientesAsesor = await Cliente.find({ asesor: user.id }).select('_id').lean();
                query = { cliente: { $in: clientesAsesor.map(c => c._id) }, tipoCredito: 'Individual' };
            } else {
                query = { tipoCredito: 'Individual' };
            }
        } else if (req.query.asesor && req.query.asesor !== 'todos') {
            const aId = req.query.asesor;
            const aIdObj = mongoose.Types.ObjectId.isValid(aId) ? new mongoose.Types.ObjectId(aId) : aId;
            const [gruposAsesor, clientesAsesor] = await Promise.all([
                Grupo.find({
                    $or: [
                        { asesor: aId },
                        ...(mongoose.Types.ObjectId.isValid(aId) ? [{ asesor: aIdObj }] : [])
                    ]
                }).select('_id').lean(),
                Cliente.find({
                    $or: [
                        { asesor: aId },
                        ...(mongoose.Types.ObjectId.isValid(aId) ? [{ asesor: aIdObj }] : [])
                    ]
                }).select('_id').lean()
            ]);
            const grupoIds = gruposAsesor.map(g => g._id);
            const miembros = await Miembro.find({ grupo: { $in: grupoIds } }).select('_id').lean();
            const miembroIds = miembros.map(m => m._id);
            const clienteIds = clientesAsesor.map(c => c._id);

            query = {
                $or: [
                    { miembro: { $in: miembroIds } },
                    { cliente: { $in: clienteIds } }
                ]
            };
        } else if (req.query.coordinacion && req.query.coordinacion !== 'todas') {
            const filtroGrupos = await buildFiltroCoordinacion(req.query.coordinacion, req.query.asesor);
            const filtroClientes = await buildFiltroCoordinacion(req.query.coordinacion, req.query.asesor);

            const [gruposCoord, clientesCoord] = await Promise.all([
                Grupo.find(filtroGrupos).select('_id').lean(),
                Cliente.find(filtroClientes).select('_id').lean()
            ]);
            const grupoIds = gruposCoord.map(g => g._id);
            const miembros = await Miembro.find({ grupo: { $in: grupoIds } }).select('_id').lean();
            const miembroIds = miembros.map(m => m._id);
            const clienteIds = clientesCoord.map(c => c._id);

            query = {
                $or: [
                    { miembro: { $in: miembroIds } },
                    { cliente: { $in: clienteIds } }
                ]
            };
        } else if (user && user.role) {
            const role = user.role.toLowerCase();
            if (role === 'asesor') {
                const userId = user.id;
                const asesorIdObj = mongoose.Types.ObjectId.isValid(userId) ? new mongoose.Types.ObjectId(userId) : userId;

                const [gruposAsesor, clientesAsesor] = await Promise.all([
                    Grupo.find({
                        $or: [
                            { asesor: userId },
                            ...(mongoose.Types.ObjectId.isValid(userId) ? [{ asesor: asesorIdObj }] : [])
                        ]
                    }).select('_id').lean(),
                    Cliente.find({
                        $or: [
                            { asesor: userId },
                            ...(mongoose.Types.ObjectId.isValid(userId) ? [{ asesor: asesorIdObj }] : [])
                        ]
                    }).select('_id').lean()
                ]);

                const grupoIds = gruposAsesor.map(g => g._id);
                const miembros = await Miembro.find({ grupo: { $in: grupoIds } }).select('_id').lean();
                const miembroIds = miembros.map(m => m._id);
                const clienteIds = clientesAsesor.map(c => c._id);

                query = {
                    $or: [
                        { miembro: { $in: miembroIds } },
                        { cliente: { $in: clienteIds } }
                    ]
                };
            } else if (role === 'coordinador') {
                const coordId = await obtenerCoordinacionId(user);
                const filtroGrupos = await buildFiltroCoordinacion(coordId, req.query.asesor, user.id);
                const filtroClientes = await buildFiltroCoordinacion(coordId, req.query.asesor, user.id);

                const [gruposCoord, clientesCoord] = await Promise.all([
                    Grupo.find(filtroGrupos).select('_id').lean(),
                    Cliente.find(filtroClientes).select('_id').lean()
                ]);

                const grupoIds = gruposCoord.map(g => g._id);
                const miembros = await Miembro.find({ grupo: { $in: grupoIds } }).select('_id').lean();
                const miembroIds = miembros.map(m => m._id);
                const clienteIds = clientesCoord.map(c => c._id);

                query = {
                    $or: [
                        { miembro: { $in: miembroIds } },
                        { cliente: { $in: clienteIds } }
                    ]
                };
            }
        }

        // 2. Consulta ultraligera sin populates anidados pesados ni campos innecesarios
        const creditos = await Credito.find(query)
            .select({
                tipoCredito: 1,
                ciclo: 1,
                miembro: 1,
                cliente: 1,
                estado: 1,
                estadoGrupo: 1,
                semanas: 1,
                pagoPactado: 1,
                saldoTotal: 1,
                saldoPendiente: 1,
                fechaPrimerPago: 1,
                frecuenciaPago: 1,
                semanaActual: 1,
                tasaInteres: 1,
                montoSolicitado: 1,
                motivoCancelacion: 1,
                justificacionCancelacion: 1,
                fechaCancelacion: 1,
                garantia: 1,
                ahorro: 1,
                'pagos.numeroPago': 1,
                'pagos.fechaPago': 1,
                'pagos.montoPagado': 1,
                'pagos.montoAhorro': 1,
                'pagos.montoSolidario': 1,
                'pagos.pagoSolidario': 1,
                'pagos.quienPrestoSolidario': 1,
                'pagos.recuperacionSolidario': 1,
                'pagos.metodoPago': 1,
                'pagos.numeroRecibo': 1
            })
            .sort({ ciclo: -1, createdAt: -1 })
            .lean();

        const hoy = new Date();
        const operacionesBulk = [];

        creditos.forEach(credito => {
            const totalPagado = (credito.pagos || []).reduce((acc, p) => acc + (p.montoPagado || 0) + (p.montoSolidario || 0), 0);
            const saldoCalculado = Math.max(0, (credito.saldoTotal || 0) - totalPagado);
            if ((credito.saldoPendiente === undefined || credito.saldoPendiente === null || credito.saldoPendiente === 0) && saldoCalculado > 0 && credito.estado !== 'Liquidado' && credito.estado !== 'Cancelado') {
                credito.saldoPendiente = saldoCalculado;
            }

            if (credito.estado === 'Activo' && credito.fechaPrimerPago) {
                const semanaCalculada = calcularSemanaActual(credito.fechaPrimerPago, credito.frecuenciaPago || 'Semanal', hoy);
                if (credito.semanaActual !== semanaCalculada) {
                    credito.semanaActual = semanaCalculada;
                    operacionesBulk.push({
                        updateOne: {
                            filter: { _id: credito._id },
                            update: { semanaActual: semanaCalculada }
                        }
                    });
                }
            }
        });

        if (operacionesBulk.length > 0 && operacionesBulk.length <= 200) {
            Credito.bulkWrite(operacionesBulk).catch(err => console.error('Error background bulkWrite:', err));
        }

        let creditosParaEnviar = creditos;
        if (req.query.incluirHistorico !== 'true' && req.query.todos !== 'true') {
            const miembrosConRefillPorCiclo = new Set();
            creditos.forEach(c => {
                if (c.miembro && c.tipoCredito === 'R') {
                    const miembroId = c.miembro._id ? c.miembro._id.toString() : c.miembro.toString();
                    miembrosConRefillPorCiclo.add(`${miembroId}_${c.ciclo}`);
                }
            });

            // creditosParaEnviar = creditos.filter(c => {
            //     if (c.miembro && c.tipoCredito === 'CC') {
            //         const miembroId = c.miembro._id ? c.miembro._id.toString() : c.miembro.toString();
            //         if (miembrosConRefillPorCiclo.has(`${miembroId}_${c.ciclo}`)) {
            //             return false; // Omitir el CC anterior porque el R es la continuación vigente
            //         }
            //     }
            //     return true;
            // });
            creditosParaEnviar = creditos.filter(c => {
                // Omitir CC o 16S anteriores si el miembro ya tiene un Refill (R) activo en ese ciclo
                if (c.miembro && (c.tipoCredito === 'CC' || c.tipoCredito === '16S')) {
                    const miembroId = c.miembro._id ? c.miembro._id.toString() : c.miembro.toString();
                    if (miembrosConRefillPorCiclo.has(`${miembroId}_${c.ciclo}`)) {
                        return false;
                    }
                }
                return true;
            });
        }

        res.json({
            ok: true,
            creditos: creditosParaEnviar
        });

    } catch (error) {
        logError(req, 'OBTENER_CREDITOS_ERROR', error);
        res.status(500).json({
            ok: false,
            msg: 'Error al obtener créditos'
        });
    }
};

// READ ONE
exports.obtenerCreditoPorId = async (req, res) => {
    try {
        const { id } = req.params;

        const credito = await Credito.findById(id)
            .populate({
                path: 'miembro',
                populate: { path: 'grupo' }
            })
            .populate('cliente');

        if (!credito) {
            logWarn(req, 'OBTENER_CREDITO_NOT_FOUND', 'Crédito no encontrado por ID', { id });
            return res.status(404).json({
                ok: false,
                msg: 'Crédito no encontrado'
            });
        }

        if (credito.estado === 'Activo' && credito.fechaPrimerPago) {
            const hoy = new Date();
            const semanaCalculada = calcularSemanaActual(credito.fechaPrimerPago, credito.frecuenciaPago || 'Semanal', hoy);
            if (credito.semanaActual !== semanaCalculada) {
                credito.semanaActual = semanaCalculada;
                await credito.save();
            }
        }

        res.json({
            ok: true,
            credito
        });

    } catch (error) {
        logError(req, 'OBTENER_CREDITO_POR_ID_ERROR', error, { id: req.params.id });
        res.status(500).json({
            ok: false,
            msg: 'Error al buscar crédito'
        });
    }
};

// UPDATE
exports.actualizarCredito = async (req, res) => {
    try {
        const { id } = req.params;

        const creditoOriginal = await Credito.findById(id);
        if (!creditoOriginal) {
            logWarn(req, 'ACTUALIZAR_CREDITO_NOT_FOUND', 'Intento de actualizar crédito inexistente', { id, body: req.body });
            return res.status(404).json({
                ok: false,
                msg: 'Crédito no encontrado'
            });
        }

        const permiso = await verificarPermisoSobreCredito(req, creditoOriginal);
        if (!permiso.permitido) {
            logWarn(req, 'ACTUALIZAR_CREDITO_DENEGADO', permiso.msg, { id, userId: req.user?.id });
            return res.status(permiso.status).json({ ok: false, msg: permiso.msg });
        }

        const datosActualizar = { ...req.body };
        delete datosActualizar.pagos;

        // --- AUTOMATIZACIÓN DE CÁLCULO PARA REFILL, 8S Y 16S ---
        const tipoFinal = datosActualizar.tipoCredito || creditoOriginal.tipoCredito;
        const esRefill = tipoFinal === 'R';
        const es8S = tipoFinal === '8S';

        // Asegurar que si el tipo final es 16S o CC, las semanas queden en 16 si no se especificaron
        if ((tipoFinal === '16S' || tipoFinal === 'CC') && !datosActualizar.semanas) {
            datosActualizar.semanas = 16;
        }

        const tipoCambio = datosActualizar.tipoCredito && datosActualizar.tipoCredito !== creditoOriginal.tipoCredito;
        const montoCambio = datosActualizar.montoSolicitado && parseFloat(datosActualizar.montoSolicitado) !== parseFloat(creditoOriginal.montoSolicitado);
        const semanaCambio = datosActualizar.semanaActual && parseInt(datosActualizar.semanaActual) !== parseInt(creditoOriginal.semanaActual || 1);
        const semanasCambio = datosActualizar.semanas && parseInt(datosActualizar.semanas) !== parseInt(creditoOriginal.semanas || 16);

        const esActualizacionReal = tipoCambio || montoCambio || semanaCambio || semanasCambio;

        if (esRefill && esActualizacionReal) {
            const montoSolicitado = datosActualizar.montoSolicitado || creditoOriginal.montoSolicitado;
            const semanaActual = datosActualizar.semanaActual || creditoOriginal.semanaActual || "1";
            const semanasTotal = datosActualizar.semanas || creditoOriginal.semanas || 16;

            let semanasRestantes = semanasTotal - parseInt(semanaActual) + 1;
            if (semanasRestantes <= 0) semanasRestantes = 1;

            datosActualizar.pagoPactado = montoSolicitado / semanasRestantes;
            datosActualizar.saldoTotal = montoSolicitado;
            datosActualizar.saldoPendiente = montoSolicitado;
        } else if (es8S && esActualizacionReal) {
            const montoSolicitado = datosActualizar.montoSolicitado || creditoOriginal.montoSolicitado;
            const porc = datosActualizar.porcentajeGarantia !== undefined
                ? datosActualizar.porcentajeGarantia
                : (creditoOriginal.porcentajeGarantia !== undefined ? creditoOriginal.porcentajeGarantia : 10);

            // En 8S las semanas siempre deben fijarse en 8
            const semanasNum = 8;
            datosActualizar.semanas = semanasNum;

            // Garantía sobre el monto solicitado (duplicada para 8S)
            if (datosActualizar.garantia === undefined || isNaN(Number(datosActualizar.garantia))) {
                const montoActual = Number(montoSolicitado) || 0;
                const porcActual = Number(porc) || 10;
                const garantiaBase = montoActual * (porcActual / 100);
                datosActualizar.garantia = !isNaN(garantiaBase) ? (garantiaBase * 2) : 0;
            }

            let pactado8 = (datosActualizar.pagoPactado !== undefined && datosActualizar.pagoPactado !== null && datosActualizar.pagoPactado !== '')
                ? Number(datosActualizar.pagoPactado)
                : (creditoOriginal.pagoPactado || null);

            if (!pactado8) {
                const meses = datosActualizar.equivalenciaMeses || creditoOriginal.equivalenciaMeses || 4;
                const tasa = datosActualizar.tasaInteres || creditoOriginal.tasaInteres || 0;
                const totalConInteres = montoSolicitado * (1 + (tasa * meses / 100));
                pactado8 = Math.ceil(totalConInteres / semanasNum);
            } else if ((pactado8 * 8) < montoSolicitado) {
                // Si viene el pactado base de 16 semanas, se duplica para 8S
                pactado8 = pactado8 * 2;
            }

            datosActualizar.pagoPactado = pactado8;
            const nuevoSaldoTotal = pactado8 * semanasNum;
            datosActualizar.saldoTotal = nuevoSaldoTotal;

            const totalPagado = (creditoOriginal.pagos || []).reduce((acc, p) => acc + (p.montoPagado || 0), 0);
            datosActualizar.saldoPendiente = Math.max(0, nuevoSaldoTotal - totalPagado);
        }
        // --- FIN AUTOMATIZACIÓN ---

        const creditoActualizado = await Credito.findByIdAndUpdate(
            id,
            datosActualizar,
            { new: true }
        );

        if (!creditoActualizado) {
            logWarn(req, 'ACTUALIZAR_CREDITO_FALLIDO', 'No se pudo actualizar el crédito tras búsqueda', { id });
            return res.status(404).json({
                ok: false,
                msg: 'Crédito no encontrado'
            });
        }

        if (datosActualizar.fechaPrimerPago || datosActualizar.diaPago) {
            const diaFinal = datosActualizar.diaPago || (datosActualizar.fechaPrimerPago ? obtenerDiaSemana(datosActualizar.fechaPrimerPago) : undefined);
            if (diaFinal) {
                if (creditoActualizado.cliente) {
                    await Cliente.findByIdAndUpdate(creditoActualizado.cliente, { diaPago: diaFinal, diaVisita: diaFinal });
                }
                if (creditoActualizado.miembro) {
                    const miembroDoc = await Miembro.findById(creditoActualizado.miembro).select('grupo').lean();
                    if (miembroDoc && miembroDoc.grupo) {
                        await Grupo.findByIdAndUpdate(miembroDoc.grupo, { diaVisita: diaFinal, diaPago: diaFinal });
                    }
                }
            }
        }

        logAccion(req, 'ACTUALIZAR_CREDITO', {
            descripcion: `Crédito actualizado (ID: ${id}) - Tipo: ${creditoActualizado.tipoCredito} | Monto: $${creditoActualizado.montoSolicitado}`,
            datos: { id, cambios: datosActualizar, esRefill },
            resultado: { creditoId: creditoActualizado._id, saldoPendiente: creditoActualizado.saldoPendiente, estado: creditoActualizado.estado }
        });

        res.json({
            ok: true,
            credito: creditoActualizado
        });

    } catch (error) {
        logError(req, 'ACTUALIZAR_CREDITO_ERROR', error, { id: req.params.id, body: req.body });
        res.status(500).json({
            ok: false,
            msg: 'Error al actualizar crédito'
        });
    }
};

// DELETE
exports.eliminarCredito = async (req, res) => {
    try {
        const { id } = req.params;

        const creditoEliminado = await Credito.findByIdAndDelete(id);

        if (!creditoEliminado) {
            logWarn(req, 'ELIMINAR_CREDITO_NOT_FOUND', 'Intento de eliminar crédito inexistente', { id });
            return res.status(404).json({
                ok: false,
                msg: 'Crédito no encontrado'
            });
        }

        logAccion(req, 'ELIMINAR_CREDITO', {
            descripcion: `Crédito eliminado (ID: ${id}) - Tipo: ${creditoEliminado.tipoCredito}, Ciclo: ${creditoEliminado.ciclo}`,
            datos: { id },
            resultado: {
                creditoId: id,
                miembro: creditoEliminado.miembro,
                cliente: creditoEliminado.cliente,
                saldoPendiente: creditoEliminado.saldoPendiente
            }
        });

        res.json({
            ok: true,
            msg: 'Crédito eliminado correctamente'
        });

    } catch (error) {
        logError(req, 'ELIMINAR_CREDITO_ERROR', error, { id: req.params.id });
        res.status(500).json({
            ok: false,
            msg: 'Error al eliminar crédito'
        });
    }
};

// CANCELACIÓN JUSTIFICADA (REFILL / CAMBIO DE CICLO)
exports.cancelarCreditoJustificado = async (req, res) => {
    try {
        const { id } = req.params;
        const { motivo, justificacion, notas } = req.body;

        const credito = await Credito.findById(id);

        if (!credito) {
            logWarn(req, 'CANCELAR_CREDITO_NOT_FOUND', 'Crédito no encontrado para cancelación justificada', { id });
            return res.status(404).json({
                ok: false,
                msg: 'Crédito no encontrado'
            });
        }

        const permiso = await verificarPermisoSobreCredito(req, credito);
        if (!permiso.permitido) {
            logWarn(req, 'CANCELAR_CREDITO_DENEGADO', permiso.msg, { id, userId: req.user?.id });
            return res.status(permiso.status).json({ ok: false, msg: permiso.msg });
        }

        const saldoAnterior = credito.saldoPendiente;
        const motivoTexto = motivo || 'CANCELACION_REFILL';
        const justificacionFinal = justificacion || (motivo === 'CAMBIO_CICLO' ? 'Cancelación por Cambio de Ciclo' : 'Cancelación por Refill');

        credito.saldoPendiente = 0;
        credito.estado = 'Liquidado';
        credito.motivoCancelacion = motivoTexto;
        credito.justificacionCancelacion = notas ? `${justificacionFinal}: ${notas}` : justificacionFinal;
        credito.fechaCancelacion = new Date();

        if (req.user && (req.user.id || req.user._id)) {
            credito.canceladoPor = req.user.id || req.user._id;
        }

        await credito.save();

        logAccion(req, 'CANCELAR_CREDITO_JUSTIFICADO', {
            descripcion: `Crédito cancelado justificadamente (ID: ${id}) - Motivo: ${justificacionFinal} - Saldo liquidado: $${saldoAnterior}`,
            datos: { id, motivo: motivoTexto, justificacion: justificacionFinal, saldoAnterior, notas },
            resultado: {
                creditoId: id,
                estado: credito.estado,
                saldoPendiente: credito.saldoPendiente,
                fechaCancelacion: credito.fechaCancelacion
            }
        });

        res.json({
            ok: true,
            msg: 'Crédito cancelado y saldado a $0 correctamente por justificación.',
            credito
        });

    } catch (error) {
        logError(req, 'CANCELAR_CREDITO_JUSTIFICADO_ERROR', error, { id: req.params.id, body: req.body });
        res.status(500).json({
            ok: false,
            msg: 'Error al cancelar crédito justificadamente',
            error: error.message
        });
    }
};

// REGISTRAR PAGO
exports.registrarPago = async (req, res) => {
    try {
        const { id } = req.params;
        const {
            montoPagado, fechaPago, pagoSolidario, miembro: beneficiarioId, beneficiario, beneficiarioId: beneficiarioIdAlt, metodoPago,
            efectivoCredito, transferenciaCredito, tarjetaCredito, depositoCredito,
            montoSolidario, efectivoSolidario, transferenciaSolidario, tarjetaSolidario, depositoSolidario,
            montoAhorro, efectivoAhorro, transferenciaAhorro, tarjetaAhorro, depositoAhorro,
            recuperacionSolidario, numeroRecibo, ubicacion, numeroPago
        } = req.body;

        const beneficiariosSolidarios = Array.isArray(req.body.beneficiariosSolidarios)
            ? req.body.beneficiariosSolidarios
            : Array.isArray(req.body.beneficiarios)
                ? req.body.beneficiarios
                : undefined;

        const beneficiarioFinal = beneficiarioId
            || beneficiario
            || beneficiarioIdAlt
            || (req.body.beneficiario && req.body.beneficiario.miembro)
            || (Array.isArray(beneficiariosSolidarios) && beneficiariosSolidarios[0] && beneficiariosSolidarios[0].miembro);

        const creditoOrigen = await Credito.findById(id);
        if (!creditoOrigen) {
            logWarn(req, 'REGISTRAR_PAGO_ORIGEN_NOT_FOUND', 'Crédito de origen no encontrado para registrar pago', { id, body: req.body });
            return res.status(404).json({ ok: false, msg: 'Crédito de origen no encontrado' });
        }

        const permiso = await verificarPermisoSobreCredito(req, creditoOrigen);
        if (!permiso.permitido) {
            logWarn(req, 'REGISTRAR_PAGO_DENEGADO', permiso.msg, { creditoId: id, userId: req.user?.id });
            return res.status(permiso.status).json({ ok: false, msg: permiso.msg });
        }

        // Si es pago solidario grupal, verificar que los beneficiarios pertenezcan al MISMO grupo que el crédito origen
        if (pagoSolidario && creditoOrigen.miembro && permiso.grupoId) {
            const idsBeneficiarios = [];
            if (beneficiarioFinal) idsBeneficiarios.push(extraerIdStr(beneficiarioFinal));
            if (Array.isArray(beneficiariosSolidarios)) {
                for (const b of beneficiariosSolidarios) {
                    const bId = extraerIdStr(b?.miembro || b?.id || b);
                    if (bId) idsBeneficiarios.push(bId);
                }
            }
            const idsUnicos = [...new Set(idsBeneficiarios.filter(Boolean))];
            if (idsUnicos.length > 0) {
                const miembrosBenef = await Miembro.find({ _id: { $in: idsUnicos } }).select('grupo').lean();
                const ajeno = miembrosBenef.find(m => String(m.grupo) !== String(permiso.grupoId));
                if (ajeno) {
                    logWarn(req, 'PAGO_SOLIDARIO_GRUPO_DISTINTO', 'Intento de aplicar pago solidario a miembro de otro grupo', {
                        creditoId: id, grupoOrigen: permiso.grupoId, miembroAjeno: ajeno._id, grupoAjeno: ajeno.grupo
                    });
                    return res.status(403).json({
                        ok: false,
                        msg: 'El beneficiario del pago solidario no pertenece al mismo grupo que el crédito de origen'
                    });
                }
            }
        }

        let montoCreditoNum = Number(montoPagado) || 0;
        let montoSolidarioNum = Number(montoSolidario) || 0;
        const montoAhorroNum = Number(montoAhorro) || 0;

        if (pagoSolidario) {
            if (montoSolidarioNum === 0 && montoCreditoNum > 0) {
                montoSolidarioNum = montoCreditoNum;
                montoCreditoNum = 0;
            }
            if (montoSolidarioNum > 0 && montoCreditoNum === montoSolidarioNum) {
                montoCreditoNum = 0;
            }
        }

        const sumaTotal = montoCreditoNum + montoSolidarioNum + montoAhorroNum;

        // --- MANEJO DE CRÉDITO INDIVIDUAL ---
        if (creditoOrigen.tipoCredito === 'Individual') {
            if (creditoOrigen.estado === 'Liquidado' && montoCreditoNum > 0) {
                logWarn(req, 'REGISTRAR_PAGO_INDIVIDUAL_LIQUIDADO', 'Intento de abonar a crédito Individual ya liquidado', { creditoId: id, montoCreditoNum });
                return res.status(400).json({ ok: false, msg: 'El crédito ya está liquidado' });
            }
            if (sumaTotal <= 0) {
                logWarn(req, 'REGISTRAR_PAGO_INDIVIDUAL_MONTO_CERO', 'Monto total ingresado es 0 o menor', { creditoId: id, body: req.body });
                return res.status(400).json({ ok: false, msg: 'El monto total ingresado debe ser mayor a 0' });
            }

            const fechaPagoObj = fechaPago ? new Date(fechaPago) : new Date();
            const numeroPagoNum = numeroPago ? Number(numeroPago) : null;

            const VENTANA_DOBLE_CLIC_MS = 30 * 1000;
            const esDobleClic = (creditoOrigen.pagos || []).some(p => {
                const fechaExistente = new Date(p.fechaPago);
                const diferenciaMs = Math.abs(fechaPagoObj - fechaExistente);
                const coincideSemana = numeroPagoNum && p.numeroPago ? p.numeroPago === numeroPagoNum : true;
                return (
                    diferenciaMs <= VENTANA_DOBLE_CLIC_MS &&
                    p.montoPagado === montoCreditoNum &&
                    p.metodoPago === (metodoPago || 'EFECTIVO') &&
                    p.montoSolidario === montoSolidarioNum &&
                    p.montoAhorro === montoAhorroNum &&
                    coincideSemana
                );
            });
            if (esDobleClic) {
                logWarn(req, 'REGISTRAR_PAGO_INDIVIDUAL_DOBLE_CLIC', 'Posible doble clic detectado (mismo pago en < 30s)', {
                    creditoId: id, montoCredito: montoCreditoNum, metodoPago
                });
                return res.status(400).json({ ok: false, msg: 'Pago duplicado: ya se registró este mismo monto hace menos de 30 segundos. Si es un abono diferente, espera un momento e intenta de nuevo.' });
            }

            if (montoCreditoNum > creditoOrigen.saldoPendiente) {
                logWarn(req, 'REGISTRAR_PAGO_INDIVIDUAL_EXCEDE_SALDO', 'El abono excede el saldo pendiente total del crédito', {
                    creditoId: id, montoCreditoNum, saldoPendiente: creditoOrigen.saldoPendiente
                });
                return res.status(400).json({
                    ok: false,
                    msg: `El monto a registrar ($${montoCreditoNum}) excede el saldo pendiente del crédito ($${creditoOrigen.saldoPendiente}).`
                });
            }

            const saldoAnterior = creditoOrigen.saldoPendiente;
            const semanaCalendario = Number(calcularSemanaActual(creditoOrigen.fechaPrimerPago, creditoOrigen.frecuenciaPago || 'Semanal', fechaPagoObj)) || 1;
            const numSemana = (numeroPagoNum && Number(numeroPagoNum) > 0) ? Number(numeroPagoNum) : semanaCalendario;

            let efRestante = Number(efectivoCredito) || 0;
            let trRestante = Number(transferenciaCredito) || 0;
            let tjRestante = Number(tarjetaCredito) || 0;
            let dpRestante = Number(depositoCredito) || 0;

            if (efRestante === 0 && trRestante === 0 && tjRestante === 0 && dpRestante === 0 && montoCreditoNum > 0) {
                if (metodoPago === 'TRANSFERENCIA') trRestante = montoCreditoNum;
                else if (metodoPago === 'TARJETA') tjRestante = montoCreditoNum;
                else if (metodoPago === 'DEPOSITO') dpRestante = montoCreditoNum;
                else efRestante = montoCreditoNum;
            }

            let cuotaMetodo = metodoPago || 'EFECTIVO';
            const usedMethods = [efRestante, trRestante, tjRestante, dpRestante].filter(v => v > 0);
            if (usedMethods.length > 1) {
                cuotaMetodo = 'MIXTO';
            } else if (trRestante > 0) cuotaMetodo = 'TRANSFERENCIA';
            else if (tjRestante > 0) cuotaMetodo = 'TARJETA';
            else if (dpRestante > 0) cuotaMetodo = 'DEPOSITO';
            else cuotaMetodo = 'EFECTIVO';

            const esAtraso = numSemana < semanaCalendario;
            const esAdelanto = numSemana > semanaCalendario;

            let totalHistInd = (creditoOrigen.pagos || []).reduce((acc, p) => acc + (p.montoPagado || 0) + (p.montoSolidario || 0), 0);
            const totalPagadoNuevo = totalHistInd + montoCreditoNum + (montoSolidarioNum || 0);

            const nuevoPago = {
                numeroPago: numSemana,
                montoPagado: montoCreditoNum,
                efectivoCredito: efRestante,
                transferenciaCredito: trRestante,
                tarjetaCredito: tjRestante,
                depositoCredito: dpRestante,
                pagoSolidario: !!pagoSolidario,
                montoSolidario: montoSolidarioNum || 0,
                efectivoSolidario: efectivoSolidario || 0,
                transferenciaSolidario: transferenciaSolidario || 0,
                tarjetaSolidario: tarjetaSolidario || 0,
                depositoSolidario: depositoSolidario || 0,
                montoAhorro: montoAhorroNum || 0,
                efectivoAhorro: efectivoAhorro || 0,
                transferenciaAhorro: transferenciaAhorro || 0,
                tarjetaAhorro: tarjetaAhorro || 0,
                depositoAhorro: depositoAhorro || 0,
                recuperacionSolidario: !!recuperacionSolidario,
                esAdelanto,
                esAtraso,
                fechaPago: fechaPagoObj,
                metodoPago: cuotaMetodo,
                numeroRecibo: numeroRecibo || null,
                totalPagado: totalPagadoNuevo,
                quienPrestoSolidario: creditoOrigen.miembro,
                beneficiariosSolidarios: [],
                ...(ubicacion ? { ubicacion } : {})
            };

            creditoOrigen.pagos.push(nuevoPago);
            creditoOrigen.saldoPendiente -= montoCreditoNum;

            if (pagoSolidario) {
                if (recuperacionSolidario) {
                    creditoOrigen.saldoSolidario = Math.max(0, (creditoOrigen.saldoSolidario || 0) - montoCreditoNum);
                } else {
                    creditoOrigen.saldoSolidario = (creditoOrigen.saldoSolidario || 0) + montoSolidarioNum;
                }
            }

            if (montoAhorroNum > 0) {
                creditoOrigen.ahorro.montoTotal = (creditoOrigen.ahorro.montoTotal || 0) + montoAhorroNum;
            }

            if (creditoOrigen.saldoPendiente <= 0) {
                creditoOrigen.saldoPendiente = 0;
                creditoOrigen.estado = 'Liquidado';
            }

            await creditoOrigen.save();

            logAccion(req, 'REGISTRAR_PAGO_INDIVIDUAL', {
                descripcion: `Pago Individual #${numSemana} registrado en Crédito ${id} por $${montoCreditoNum} (Ahorro: $${montoAhorroNum})`,
                datos: { creditoId: id, montoCreditoNum, montoAhorroNum, metodoPago, numeroRecibo },
                resultado: {
                    numerosPago: `${numSemana}`,
                    saldoAnterior,
                    nuevoSaldo: creditoOrigen.saldoPendiente,
                    estado: creditoOrigen.estado,
                    totalPagosEnCredito: creditoOrigen.pagos.length
                }
            });

            return res.json({
                ok: true,
                msg: 'Pago registrado correctamente (Individual)',
                credito: creditoOrigen
            });
        }
        // --- FIN DE MANEJO DE CRÉDITO INDIVIDUAL ---

        // --- MANEJO DE MÚLTIPLES BENEFICIARIOS (APOYO SOLIDARIO) ---
        if (pagoSolidario && !recuperacionSolidario && Array.isArray(beneficiariosSolidarios)) {
            let totalSolidarioOtorgado = 0;
            const detallesBeneficiariosAplicados = [];
            const beneficiariosNoEncontrados = [];

            for (const item of beneficiariosSolidarios) {
                const bId = item.miembro;
                const bMonto = Number(item.monto);

                const creditoDestino = await Credito.findOne({ miembro: bId, estado: 'Activo' }).sort({ tipoCredito: -1, createdAt: -1 });
                if (creditoDestino) {
                    const fechaPagoObj = fechaPago ? new Date(fechaPago) : new Date();
                    const existeDuplicado = (creditoDestino.pagos || []).some(p => {
                        const fechaPagoExistente = new Date(p.fechaPago);
                        const mismoOrigen = p.quienPrestoSolidario && creditoOrigen.miembro && p.quienPrestoSolidario.toString() === creditoOrigen.miembro.toString();
                        return (
                            fechaPagoExistente.toDateString() === fechaPagoObj.toDateString() &&
                            p.montoSolidario === bMonto &&
                            p.metodoPago === (metodoPago || 'EFECTIVO') &&
                            mismoOrigen
                        );
                    });
                    if (existeDuplicado) {
                        logWarn(req, 'SOLIDARIO_MULTIPLE_DUPLICADO_OMITIDO', `Pago solidario duplicado omitido para miembro beneficiario ${bId}`, { bMonto, metodoPago });
                        continue;
                    }
                    const semCalculadaDestino = Number(calcularSemanaActual(
                        creditoDestino.fechaPrimerPago,
                        creditoDestino.frecuenciaPago || 'Semanal',
                        fechaPagoObj
                    )) || 1;
                    const maxSemDestino = Number(creditoDestino.semanas) || 16;
                    const numeroPagoB = Math.min(maxSemDestino, Math.max(1, semCalculadaDestino));
                    const nuevoPagoDestino = {
                        numeroPago: numeroPagoB,
                        montoPagado: 0,
                        efectivoCredito: 0,
                        transferenciaCredito: 0,
                        tarjetaCredito: 0,
                        depositoCredito: 0,

                        pagoSolidario: true,
                        montoSolidario: bMonto,
                        efectivoSolidario: item.efectivoSolidario || (metodoPago === 'EFECTIVO' ? bMonto : 0),
                        transferenciaSolidario: item.transferenciaSolidario || (metodoPago === 'TRANSFERENCIA' ? bMonto : 0),
                        tarjetaSolidario: item.tarjetaSolidario || (metodoPago === 'TARJETA' ? bMonto : 0),
                        depositoSolidario: item.depositoSolidario || (metodoPago === 'DEPOSITO' ? bMonto : 0),

                        montoAhorro: 0,
                        efectivoAhorro: 0,
                        transferenciaAhorro: 0,
                        tarjetaAhorro: 0,
                        depositoAhorro: 0,

                        fechaPago: fechaPago || new Date(),
                        metodoPago: metodoPago || 'EFECTIVO',
                        totalPagado: (creditoDestino.pagos || []).reduce((acc, p) => acc + (p.montoPagado || 0) + (p.montoSolidario || 0), 0) + bMonto,
                        quienPrestoSolidario: creditoOrigen.miembro,
                        numeroRecibo: numeroRecibo || null,
                        ...(ubicacion ? { ubicacion } : {})
                    };

                    creditoDestino.pagos.push(nuevoPagoDestino);
                    creditoDestino.saldoPendiente -= bMonto;
                    creditoDestino.saldoSolidario = (creditoDestino.saldoSolidario || 0) + bMonto;

                    if (creditoDestino.saldoPendiente <= 0) {
                        creditoDestino.saldoPendiente = 0;
                        creditoDestino.estado = 'Liquidado';
                    }
                    await creditoDestino.save();
                    totalSolidarioOtorgado += bMonto;
                    detallesBeneficiariosAplicados.push({ miembroId: bId, creditoDestinoId: creditoDestino._id, monto: bMonto });
                } else {
                    beneficiariosNoEncontrados.push({ miembroId: bId, monto: bMonto });
                    logWarn(req, 'SOLIDARIO_BENEFICIARIO_SIN_CREDITO_ACTIVO', `No se encontró crédito Activo para miembro beneficiario ${bId}. No se abonó el monto solidario $${bMonto}`, {
                        miembroId: bId,
                        monto: bMonto,
                        creditoOrigenId: id
                    });
                }
            }

            const fechaPagoOrigenObj = fechaPago ? new Date(fechaPago) : new Date();
            const semCalculadaOrigen = Number(calcularSemanaActual(
                creditoOrigen.fechaPrimerPago,
                creditoOrigen.frecuenciaPago || 'Semanal',
                fechaPagoOrigenObj
            )) || 1;
            const maxSemOrigen = Number(creditoOrigen.semanas) || 16;
            const numeroPagoOrigen = Math.min(maxSemOrigen, Math.max(1, semCalculadaOrigen));
            const pagoMaster = {
                numeroPago: numeroPagoOrigen,
                montoPagado: 0,
                efectivoCredito: efectivoCredito || 0,
                transferenciaCredito: transferenciaCredito || 0,
                tarjetaCredito: tarjetaCredito || 0,
                depositoCredito: depositoCredito || 0,

                pagoSolidario: true,
                montoSolidario: totalSolidarioOtorgado,
                efectivoSolidario: efectivoSolidario || 0,
                transferenciaSolidario: transferenciaSolidario || 0,
                tarjetaSolidario: tarjetaSolidario || 0,
                depositoSolidario: depositoSolidario || 0,

                montoAhorro: montoAhorroNum,
                efectivoAhorro: efectivoAhorro || 0,
                transferenciaAhorro: transferenciaAhorro || 0,
                tarjetaAhorro: tarjetaAhorro || 0,
                depositoAhorro: depositoAhorro || 0,

                beneficiariosSolidarios: beneficiariosSolidarios,
                quienPrestoSolidario: creditoOrigen.miembro,
                fechaPago: fechaPago || new Date(),
                metodoPago: metodoPago || 'EFECTIVO',
                totalPagado: (creditoOrigen.pagos || []).reduce((acc, p) => acc + (p.montoPagado || 0) + (p.montoSolidario || 0), 0) + montoCreditoNum,
                numeroRecibo: numeroRecibo || null,
                ...(ubicacion ? { ubicacion } : {})
            };

            creditoOrigen.pagos.push(pagoMaster);
            if (montoCreditoNum > 0) {
                creditoOrigen.saldoPendiente -= montoCreditoNum;
            }
            if (montoAhorroNum > 0) {
                creditoOrigen.ahorro.montoTotal = (creditoOrigen.ahorro.montoTotal || 0) + montoAhorroNum;
            }
            if (creditoOrigen.saldoPendiente <= 0) {
                creditoOrigen.saldoPendiente = 0;
                creditoOrigen.estado = 'Liquidado';
            }
            await creditoOrigen.save();

            logAccion(req, 'REGISTRAR_PAGO_SOLIDARIO_MULTIPLE', {
                descripcion: `Apoyo solidario múltiple registrado desde crédito ${id}. Total otorgado: $${totalSolidarioOtorgado} a ${detallesBeneficiariosAplicados.length} beneficiario(s)`,
                datos: {
                    creditoOrigenId: id,
                    beneficiariosEnviados: beneficiariosSolidarios,
                    totalSolidarioOtorgado,
                    montoAhorro: montoAhorroNum
                },
                resultado: {
                    beneficiariosAplicados: detallesBeneficiariosAplicados,
                    beneficiariosFallidos: beneficiariosNoEncontrados,
                    creditoOrigenSaldo: creditoOrigen.saldoPendiente
                }
            });

            return res.json({
                ok: true,
                msg: 'Apoyos solidarios registrados correctamente',
                credito: creditoOrigen
            });
        }

        let creditoDestino;

        if (pagoSolidario && (montoSolidarioNum > 0 || beneficiarioFinal)) {
            if (!beneficiarioFinal) {
                logWarn(req, 'REGISTRAR_PAGO_SOLIDARIO_SIN_BENEFICIARIO', 'Debe especificar el miembro beneficiario del solidario', { body: req.body });
                return res.status(400).json({ ok: false, msg: 'Debe especificar el miembro beneficiario del solidario (campo miembro o beneficiario)' });
            }

            creditoDestino = await Credito.findOne({ miembro: beneficiarioFinal, estado: 'Activo' }).sort({ tipoCredito: -1, createdAt: -1 });

            if (!creditoDestino) {
                logWarn(req, 'REGISTRAR_PAGO_SOLIDARIO_DESTINO_NOT_FOUND', `No se encontró crédito Activo para el beneficiario seleccionado: ${beneficiarioFinal}`, {
                    beneficiario: beneficiarioFinal,
                    montoSolidario: montoSolidarioNum,
                    creditoOrigenId: id
                });
                return res.status(404).json({ ok: false, msg: 'No se encontró un crédito activo para el beneficiario seleccionado' });
            }
        } else {
            creditoDestino = creditoOrigen;
        }

        if (sumaTotal <= 0) {
            logWarn(req, 'REGISTRAR_PAGO_MONTO_CERO', 'El pago total debe ser mayor a 0', { body: req.body });
            return res.status(400).json({ ok: false, msg: 'El pago total debe ser mayor a 0' });
        }

        const abonoAlCredito = (pagoSolidario && !recuperacionSolidario) ? montoSolidarioNum : montoCreditoNum;

        const fechaPagoObj = fechaPago ? new Date(fechaPago) : new Date();
        const existeDuplicado = (creditoDestino.pagos || []).some(p => {
            const fechaPagoExistente = new Date(p.fechaPago);
            const mismoOrigenSolidario = pagoSolidario && !recuperacionSolidario && p.quienPrestoSolidario && creditoOrigen.miembro
                ? p.quienPrestoSolidario.toString() === creditoOrigen.miembro.toString()
                : true;
            const mismaNaturaleza = (!!p.recuperacionSolidario === !!recuperacionSolidario) && (!!p.pagoSolidario === !!pagoSolidario);
            return (
                fechaPagoExistente.toDateString() === fechaPagoObj.toDateString() &&
                p.montoPagado === montoCreditoNum &&
                p.montoSolidario === montoSolidarioNum &&
                p.metodoPago === (metodoPago || 'EFECTIVO') &&
                p.montoAhorro === montoAhorroNum &&
                mismoOrigenSolidario &&
                mismaNaturaleza
            );
        });
        if (existeDuplicado) {
            logWarn(req, 'REGISTRAR_PAGO_DUPLICADO', 'Ya existe un pago igual registrado para este crédito en el mismo día', {
                creditoDestinoId: creditoDestino._id,
                montoPagado: montoCreditoNum,
                montoSolidario: montoSolidarioNum,
                fecha: fechaPagoObj.toISOString(),
                metodoPago
            });
            return res.status(400).json({ ok: false, msg: 'Ya existe un pago igual registrado para este crédito en el mismo día.' });
        }

        const saldoAnteriorDestino = creditoDestino.saldoPendiente;

        const nuevosPagos = distribuirCuotasPago({
            montoCreditoNum,
            pagoPactado: creditoDestino.pagoPactado,
            pagosExistentes: creditoDestino.pagos || [],
            fechaPagoObj,
            fechaPrimerPago: creditoDestino.fechaPrimerPago,
            frecuenciaPago: creditoDestino.frecuenciaPago,
            metodoPago,
            numeroRecibo,
            ubicacion,
            efectivoCredito,
            transferenciaCredito,
            tarjetaCredito,
            depositoCredito,
            montoAhorroNum,
            efectivoAhorro,
            transferenciaAhorro,
            tarjetaAhorro,
            depositoAhorro,
            pagoSolidario: !!pagoSolidario,
            montoSolidarioNum,
            efectivoSolidario,
            transferenciaSolidario,
            tarjetaSolidario,
            depositoSolidario,
            recuperacionSolidario: !!recuperacionSolidario,
            quienPrestoSolidario: (pagoSolidario && !recuperacionSolidario) ? creditoOrigen.miembro : undefined,
            beneficiariosSolidarios: ((pagoSolidario && !recuperacionSolidario) || recuperacionSolidario) && beneficiariosSolidarios ? beneficiariosSolidarios : undefined
        });

        let totalHistoricoDestino = (creditoDestino.pagos || []).reduce((acc, p) => acc + (p.montoPagado || 0) + (p.montoSolidario || 0), 0);
        for (const pItem of nuevosPagos) {
            totalHistoricoDestino += (pItem.montoPagado || 0) + (pItem.montoSolidario || 0);
            pItem.totalPagado = totalHistoricoDestino;
            creditoDestino.pagos.push(pItem);
        }

        const esSolidarioMismoCredito = pagoSolidario && !recuperacionSolidario && creditoDestino._id && creditoOrigen._id && creditoDestino._id.toString() === creditoOrigen._id.toString();
        if (!esSolidarioMismoCredito) {
            creditoDestino.saldoPendiente -= abonoAlCredito;
        }

        if (recuperacionSolidario) {
            const montoADescontar = montoSolidarioNum > 0 ? montoSolidarioNum : (montoCreditoNum > 0 ? montoCreditoNum : abonoAlCredito);
            creditoDestino.saldoSolidario = Math.max(0, (creditoDestino.saldoSolidario || 0) - montoADescontar);
        } else if (pagoSolidario) {
            creditoDestino.saldoSolidario = (creditoDestino.saldoSolidario || 0) + montoSolidarioNum;
        }

        if (montoAhorroNum > 0) {
            creditoDestino.ahorro.montoTotal = (creditoDestino.ahorro.montoTotal || 0) + montoAhorroNum;
        }

        if (creditoDestino.saldoPendiente <= 0) {
            creditoDestino.saldoPendiente = 0;
            creditoDestino.estado = 'Liquidado';
        }

        await creditoDestino.save();

        const numerosPagoDestinoStr = nuevosPagos.map(p => p.numeroPago).join(', ');
        logAccion(req, 'REGISTRAR_PAGO', {
            descripcion: `Pago #${numerosPagoDestinoStr} registrado en Crédito ${creditoDestino._id} (Monto: $${montoCreditoNum}, Solidario: $${montoSolidarioNum}, Ahorro: $${montoAhorroNum})`,
            datos: {
                creditoDestinoId: creditoDestino._id,
                creditoOrigenId: id,
                pagoSolidario: !!pagoSolidario,
                recuperacionSolidario: !!recuperacionSolidario,
                montoPagado: montoCreditoNum,
                montoSolidario: montoSolidarioNum,
                montoAhorro: montoAhorroNum,
                metodoPago,
                numeroRecibo
            },
            resultado: {
                numerosPago: numerosPagoDestinoStr,
                saldoAnterior: saldoAnteriorDestino,
                nuevoSaldoPendiente: creditoDestino.saldoPendiente,
                saldoSolidario: creditoDestino.saldoSolidario,
                estado: creditoDestino.estado,
                totalPagos: creditoDestino.pagos.length
            }
        });

        res.json({
            ok: true,
            msg: (pagoSolidario && !recuperacionSolidario) ? 'Apoyo solidario aplicado al beneficiario' : 'Pago registrado correctamente',
            credito: creditoDestino
        });

    } catch (error) {
        logError(req, 'REGISTRAR_PAGO_ERROR', error, { creditoId: req.params.id, body: req.body });
        res.status(500).json({
            ok: false,
            msg: 'Error al registrar pago',
            error: error.message
        });
    }
};

// PAGOS CON UBICACIÓN (para el mapa del admin)
exports.getPagosConUbicacion = async (req, res) => {
    try {
        const creditos = await Credito.find({
            'pagos.ubicacion.latitud': { $exists: true }
        })
            .populate({
                path: 'miembro',
                select: 'nombre apellidos rol',
                populate: {
                    path: 'grupo',
                    select: 'nombre clave asesor',
                    populate: { path: 'asesor', select: 'username nombre' }
                }
            })
            .populate({ path: 'cliente', select: 'nombre' })
            .lean();

        const puntos = [];

        for (const credito of creditos) {
            for (const pago of (credito.pagos || [])) {
                if (!pago.ubicacion?.latitud || !pago.ubicacion?.longitud) continue;

                let nombrePersona = 'Desconocido';
                let grupo = null;
                let asesor = null;

                if (credito.miembro) {
                    const m = credito.miembro;
                    nombrePersona = `${m.nombre || ''} ${m.apellidos || ''}`.trim();
                    if (m.grupo) {
                        grupo = m.grupo.nombre || m.grupo.clave || null;
                        asesor = m.grupo.asesor?.username || null;
                    }
                } else if (credito.cliente) {
                    nombrePersona = credito.cliente.nombre || 'Cliente';
                }

                puntos.push({
                    creditoId: credito._id,
                    pagoId: pago._id,
                    numeroPago: pago.numeroPago,
                    fechaPago: pago.fechaPago,
                    montoPagado: pago.montoPagado || 0,
                    montoSolidario: pago.montoSolidario || 0,
                    totalPagado: pago.totalPagado || 0,
                    metodoPago: pago.metodoPago,
                    numeroRecibo: pago.numeroRecibo,
                    tipoCredito: credito.tipoCredito,
                    persona: nombrePersona,
                    grupo,
                    asesor,
                    ubicacion: pago.ubicacion
                });
            }
        }

        puntos.sort((a, b) => new Date(b.fechaPago) - new Date(a.fechaPago));

        res.json({ ok: true, total: puntos.length, puntos });
    } catch (error) {
        logError(req, 'GET_PAGOS_CON_UBICACION_ERROR', error);
        res.status(500).json({ ok: false, msg: 'Error al obtener pagos con ubicación', error: error.message });
    }
};

// REGISTRAR ABONO A GARANTÍA
exports.registrarAbonoGarantia = async (req, res) => {
    try {
        const { id } = req.params;
        const { monto, fecha } = req.body;

        const credito = await Credito.findById(id);

        if (!credito) {
            logWarn(req, 'ABONO_GARANTIA_CREDITO_NOT_FOUND', 'Crédito no encontrado para abono de garantía', { id, body: req.body });
            return res.status(404).json({
                ok: false,
                msg: 'Crédito no encontrado'
            });
        }

        const permiso = await verificarPermisoSobreCredito(req, credito);
        if (!permiso.permitido) {
            logWarn(req, 'ABONO_GARANTIA_DENEGADO', permiso.msg, { id, userId: req.user?.id });
            return res.status(permiso.status).json({ ok: false, msg: permiso.msg });
        }

        if (monto <= 0) {
            logWarn(req, 'ABONO_GARANTIA_MONTO_INVALIDO', 'El monto de garantía debe ser mayor a 0', { id, monto });
            return res.status(400).json({
                ok: false,
                msg: 'El monto debe ser mayor a 0'
            });
        }

        if (!credito.garantia || typeof credito.garantia === 'number') {
            const montoActual = typeof credito.garantia === 'number' ? credito.garantia : 0;
            credito.garantia = {
                montoCalculado: montoActual,
                pagos: []
            };
        } else if (!credito.garantia.pagos) {
            credito.garantia.pagos = [];
        }

        credito.garantia.pagos.push({
            monto,
            fecha: fecha || new Date()
        });

        await credito.save();

        logAccion(req, 'REGISTRAR_ABONO_GARANTIA', {
            descripcion: `Abono a garantía de $${monto} registrado en Crédito ${id}`,
            datos: { creditoId: id, monto, fecha },
            resultado: { creditoId: id, totalPagosGarantia: credito.garantia.pagos.length }
        });

        res.json({
            ok: true,
            msg: 'Abono a garantía registrado correctamente',
            credito
        });

    } catch (error) {
        logError(req, 'REGISTRAR_ABONO_GARANTIA_ERROR', error, { creditoId: req.params.id, body: req.body });
        res.status(500).json({
            ok: false,
            msg: 'Error al registrar abono a garantía',
            error: error.message
        });
    }
};

// Helper interno para distribuir cuotas y detectar adelantos
function distribuirCuotasPago({
    montoCreditoNum,
    pagoPactado,
    pagosExistentes = [],
    fechaPagoObj,
    fechaPrimerPago,
    frecuenciaPago,
    metodoPago,
    numeroRecibo,
    ubicacion,
    efectivoCredito = 0,
    transferenciaCredito = 0,
    tarjetaCredito = 0,
    depositoCredito = 0,
    montoAhorroNum = 0,
    efectivoAhorro = 0,
    transferenciaAhorro = 0,
    tarjetaAhorro = 0,
    depositoAhorro = 0,
    pagoSolidario = false,
    montoSolidarioNum = 0,
    efectivoSolidario = 0,
    transferenciaSolidario = 0,
    tarjetaSolidario = 0,
    depositoSolidario = 0,
    recuperacionSolidario = false,
    quienPrestoSolidario,
    beneficiariosSolidarios,
    tipoCredito = 'CC',
    numeroPagoEspecifico = null
}) {
    const semanaCalendario = Number(calcularSemanaActual(fechaPrimerPago, frecuenciaPago || 'Semanal', fechaPagoObj)) || 1;

    if (numeroPagoEspecifico && Number(numeroPagoEspecifico) > 0) {
        const numEsp = Number(numeroPagoEspecifico);
        const esAtraso = numEsp < semanaCalendario;
        const esAdelanto = numEsp > semanaCalendario;

        let efRestante = Number(efectivoCredito) || 0;
        let trRestante = Number(transferenciaCredito) || 0;
        let tjRestante = Number(tarjetaCredito) || 0;
        let dpRestante = Number(depositoCredito) || 0;

        if (efRestante === 0 && trRestante === 0 && tjRestante === 0 && dpRestante === 0 && montoCreditoNum > 0) {
            if (metodoPago === 'TRANSFERENCIA') trRestante = montoCreditoNum;
            else if (metodoPago === 'TARJETA') tjRestante = montoCreditoNum;
            else if (metodoPago === 'DEPOSITO') dpRestante = montoCreditoNum;
            else efRestante = montoCreditoNum;
        }

        return [{
            numeroPago: numEsp,
            montoPagado: montoCreditoNum,
            efectivoCredito: efRestante,
            transferenciaCredito: trRestante,
            tarjetaCredito: tjRestante,
            depositoCredito: dpRestante,
            pagoSolidario: !!pagoSolidario,
            montoSolidario: montoSolidarioNum,
            efectivoSolidario,
            transferenciaSolidario,
            tarjetaSolidario,
            depositoSolidario,
            montoAhorro: montoAhorroNum,
            efectivoAhorro,
            transferenciaAhorro,
            tarjetaAhorro,
            depositoAhorro,
            recuperacionSolidario: !!recuperacionSolidario,
            esAdelanto,
            esAtraso,
            fechaPago: fechaPagoObj,
            metodoPago: metodoPago || 'EFECTIVO',
            numeroRecibo: numeroRecibo || null,
            quienPrestoSolidario,
            beneficiariosSolidarios,
            ...(ubicacion ? { ubicacion } : {})
        }];
    }

    if (pagoSolidario || recuperacionSolidario || montoCreditoNum <= 0 || !pagoPactado || pagoPactado <= 0) {
        let numeroPago = 1;
        if (pagosExistentes.length > 0) {
            const ultimoPago = pagosExistentes[pagosExistentes.length - 1];
            const fechaUltimo = new Date(ultimoPago.fechaPago);
            if (fechaPagoObj.toDateString() === fechaUltimo.toDateString()) {
                numeroPago = ultimoPago.numeroPago;
            } else {
                numeroPago = (ultimoPago.numeroPago || 0) + 1;
            }
        }
        return [{
            numeroPago,
            montoPagado: montoCreditoNum,
            efectivoCredito,
            transferenciaCredito,
            tarjetaCredito,
            depositoCredito,
            pagoSolidario: !!pagoSolidario,
            montoSolidario: montoSolidarioNum,
            efectivoSolidario,
            transferenciaSolidario,
            tarjetaSolidario,
            depositoSolidario,
            montoAhorro: montoAhorroNum,
            efectivoAhorro,
            transferenciaAhorro,
            tarjetaAhorro,
            depositoAhorro,
            recuperacionSolidario: !!recuperacionSolidario,
            esAdelanto: false,
            fechaPago: fechaPagoObj,
            metodoPago: metodoPago || 'EFECTIVO',
            numeroRecibo: numeroRecibo || null,
            quienPrestoSolidario,
            beneficiariosSolidarios,
            ...(ubicacion ? { ubicacion } : {})
        }];
    }

    const pagadoPorSemana = {};
    pagosExistentes.forEach(p => {
        const num = p.numeroPago || 1;
        const monto = (p.montoPagado || 0) + (p.pagoSolidario && !p.recuperacionSolidario ? (p.montoSolidario || 0) : 0);
        pagadoPorSemana[num] = (pagadoPorSemana[num] || 0) + monto;
    });

    const nuevosPagos = [];
    let restanteCredito = montoCreditoNum;
    let ahorroRestante = montoAhorroNum;
    let efRestante = Number(efectivoCredito) || 0;
    let trRestante = Number(transferenciaCredito) || 0;
    let tjRestante = Number(tarjetaCredito) || 0;
    let dpRestante = Number(depositoCredito) || 0;

    if (efRestante === 0 && trRestante === 0 && tjRestante === 0 && dpRestante === 0 && montoCreditoNum > 0) {
        if (metodoPago === 'TRANSFERENCIA') trRestante = montoCreditoNum;
        else if (metodoPago === 'TARJETA') tjRestante = montoCreditoNum;
        else if (metodoPago === 'DEPOSITO') dpRestante = montoCreditoNum;
        else efRestante = montoCreditoNum;
    }

    const construirItemPago = (numPago, esAdelantoFlag, esAtrasoFlag, montoCuota) => {
        let montoPorCubrir = montoCuota;
        const efCuota = Math.min(efRestante, montoPorCubrir);
        montoPorCubrir -= efCuota;
        efRestante -= efCuota;

        const trCuota = Math.min(trRestante, montoPorCubrir);
        montoPorCubrir -= trCuota;
        trRestante -= trCuota;

        const tjCuota = Math.min(tjRestante, montoPorCubrir);
        montoPorCubrir -= tjCuota;
        tjRestante -= tjCuota;

        const dpCuota = Math.min(dpRestante, montoPorCubrir);
        montoPorCubrir -= dpCuota;
        dpRestante -= dpCuota;

        let cuotaMetodo = metodoPago || 'EFECTIVO';
        const usedMethods = [efCuota, trCuota, tjCuota, dpCuota].filter(v => v > 0);
        if (usedMethods.length > 1) {
            cuotaMetodo = 'MIXTO';
        } else if (trCuota > 0) cuotaMetodo = 'TRANSFERENCIA';
        else if (tjCuota > 0) cuotaMetodo = 'TARJETA';
        else if (dpCuota > 0) cuotaMetodo = 'DEPOSITO';
        else cuotaMetodo = 'EFECTIVO';

        const ahorroCuota = ahorroRestante;
        ahorroRestante = 0;

        return {
            numeroPago: numPago,
            montoPagado: montoCuota,
            efectivoCredito: efCuota,
            transferenciaCredito: trCuota,
            tarjetaCredito: tjCuota,
            depositoCredito: dpCuota,
            pagoSolidario: false,
            montoSolidario: 0,
            efectivoSolidario: 0,
            transferenciaSolidario: 0,
            tarjetaSolidario: 0,
            depositoSolidario: 0,
            montoAhorro: ahorroCuota,
            efectivoAhorro: ahorroCuota > 0 ? efectivoAhorro : 0,
            transferenciaAhorro: ahorroCuota > 0 ? transferenciaAhorro : 0,
            tarjetaAhorro: ahorroCuota > 0 ? tarjetaAhorro : 0,
            depositoAhorro: ahorroCuota > 0 ? depositoAhorro : 0,
            recuperacionSolidario: false,
            esAdelanto: esAdelantoFlag,
            esAtraso: esAtrasoFlag,
            fechaPago: fechaPagoObj,
            metodoPago: cuotaMetodo,
            numeroRecibo: numeroRecibo || null,
            ...(ubicacion ? { ubicacion } : {})
        };
    };

    let deudaAtrasosPasados = 0;
    for (let s = 1; s < semanaCalendario; s++) {
        const pagado = pagadoPorSemana[s] || 0;
        if (pagado < pagoPactado) {
            deudaAtrasosPasados += (pagoPactado - pagado);
        }
    }

    const faltaSemanaActual = Math.max(0, pagoPactado - (pagadoPorSemana[semanaCalendario] || 0));

    if (deudaAtrasosPasados > 0 && restanteCredito > 0) {
        let montoParaAtrasos = Math.min(restanteCredito, deudaAtrasosPasados);
        let tempAtrasos = montoParaAtrasos;

        while (tempAtrasos > 0) {
            const montoCuota = Math.min(tempAtrasos, pagoPactado);
            nuevosPagos.push(construirItemPago(semanaCalendario, false, true, montoCuota));
            tempAtrasos -= montoCuota;
            restanteCredito -= montoCuota;
        }

        let tempMonto = montoParaAtrasos;
        for (let s = 1; s < semanaCalendario && tempMonto > 0; s++) {
            const pagado = pagadoPorSemana[s] || 0;
            const falta = Math.max(0, pagoPactado - pagado);
            if (falta > 0) {
                const abono = Math.min(tempMonto, falta);
                pagadoPorSemana[s] = pagado + abono;
                tempMonto -= abono;
            }
        }
    }

    if (faltaSemanaActual > 0 && restanteCredito > 0) {
        let montoParaActual = Math.min(restanteCredito, faltaSemanaActual);
        let tempActual = montoParaActual;

        while (tempActual > 0) {
            const montoCuota = Math.min(tempActual, pagoPactado);
            nuevosPagos.push(construirItemPago(semanaCalendario, false, false, montoCuota));
            tempActual -= montoCuota;
            restanteCredito -= montoCuota;
        }

        pagadoPorSemana[semanaCalendario] = (pagadoPorSemana[semanaCalendario] || 0) + montoParaActual;
    }

    if (restanteCredito > 0) {
        let semanaFutura = semanaCalendario + 1;
        while (pagadoPorSemana[semanaFutura] && pagadoPorSemana[semanaFutura] >= pagoPactado) {
            semanaFutura++;
        }

        while (restanteCredito > 0) {
            const pagadoActual = pagadoPorSemana[semanaFutura] || 0;
            const faltaSemana = Math.max(0, pagoPactado - pagadoActual);
            const montoCuota = faltaSemana > 0 ? Math.min(restanteCredito, faltaSemana) : Math.min(restanteCredito, pagoPactado);

            nuevosPagos.push(construirItemPago(semanaFutura, true, false, montoCuota));

            pagadoPorSemana[semanaFutura] = (pagadoPorSemana[semanaFutura] || 0) + montoCuota;
            restanteCredito -= montoCuota;
            semanaFutura++;
        }
    }

    return nuevosPagos;
}

// helper interno
function generarCalendarioPagos(fechaPrimerPago, semanas, frecuenciaPago = 'Semanal', diaPago = null) {
    const fechas = [];
    const baseDate = new Date(fechaPrimerPago);
    const frec = (frecuenciaPago || 'Semanal').toLowerCase();

    let diaMesPactado = null;
    if (diaPago) {
        const m = String(diaPago).match(/\b(\d{1,2})\b/);
        if (m) {
            const num = parseInt(m[1], 10);
            if (num >= 1 && num <= 31) diaMesPactado = num;
        }
    }
    const esMensual = frec === 'mensual' || diaMesPactado !== null;
    const targetDay = diaMesPactado !== null ? diaMesPactado : baseDate.getDate();

    for (let i = 0; i < semanas; i++) {
        let nuevaFecha;
        if (esMensual) {
            const temp = new Date(baseDate.getFullYear(), baseDate.getMonth() + i, 1);
            const diasEnMes = new Date(temp.getFullYear(), temp.getMonth() + 1, 0).getDate();
            temp.setDate(Math.min(targetDay, diasEnMes));
            if (temp.getDay() === 0) {
                temp.setDate(temp.getDate() - 1);
            }
            nuevaFecha = temp;
        } else if (frec === 'bisemanal') {
            nuevaFecha = new Date(baseDate);
            nuevaFecha.setDate(baseDate.getDate() + (i * 14));
            if (nuevaFecha.getDay() === 0) nuevaFecha.setDate(nuevaFecha.getDate() - 1);
        } else if (frec === 'quincenal') {
            nuevaFecha = new Date(baseDate);
            nuevaFecha.setDate(baseDate.getDate() + (i * 15));
            if (nuevaFecha.getDay() === 0) nuevaFecha.setDate(nuevaFecha.getDate() - 1);
        } else {
            nuevaFecha = new Date(baseDate);
            nuevaFecha.setDate(baseDate.getDate() + (i * 7));
            if (nuevaFecha.getDay() === 0) nuevaFecha.setDate(nuevaFecha.getDate() - 1);
        }

        fechas.push({
            numeroPago: i + 1,
            fechaProgramada: nuevaFecha
        });
    }

    return fechas;
}

// helper interno para calcular semana actual (o periodo actual)
function calcularSemanaActual(fechaPrimerPago, frecuenciaPago, fechaReferencia = new Date()) {
    if (!fechaPrimerPago) return "1";

    const fPrimerPago = new Date(fechaPrimerPago);
    const fActual = new Date(fechaReferencia);

    fPrimerPago.setUTCHours(0, 0, 0, 0);
    fActual.setUTCHours(0, 0, 0, 0);

    const diferenciaMilisegundos = fActual.getTime() - fPrimerPago.getTime();
    const diasTranscurridos = Math.floor(diferenciaMilisegundos / (1000 * 60 * 60 * 24));

    let divisorDias = 7;
    if (frecuenciaPago === 'Quincenal' || frecuenciaPago === 'Bisemanal') {
        divisorDias = 14;
    } else if (frecuenciaPago === 'Mensual') {
        divisorDias = 30;
    }

    if (diasTranscurridos <= 0) {
        return "1";
    }

    const periodoActual = Math.floor(diasTranscurridos / divisorDias) + 1;
    return periodoActual.toString();
}

/*
* Ahorro
*/
exports.registrarAhorro = async (req, res) => {
    try {
        const { id } = req.params;
        const { monto, fecha, efectivo, transferencia, deposito, tarjeta, ubicacion } = req.body;

        const credito = await Credito.findById(id);

        if (!credito) {
            logWarn(req, 'REGISTRAR_AHORRO_NOT_FOUND', 'Crédito no encontrado para registrar ahorro', { id, body: req.body });
            return res.status(404).json({
                ok: false,
                msg: 'Crédito no encontrado'
            });
        }

        const permiso = await verificarPermisoSobreCredito(req, credito);
        if (!permiso.permitido) {
            logWarn(req, 'REGISTRAR_AHORRO_DENEGADO', permiso.msg, { id, userId: req.user?.id });
            return res.status(permiso.status).json({ ok: false, msg: permiso.msg });
        }

        if (monto <= 0) {
            logWarn(req, 'REGISTRAR_AHORRO_MONTO_INVALIDO', 'El monto de ahorro debe ser mayor a 0', { id, monto });
            return res.status(400).json({
                ok: false,
                msg: 'El monto debe ser mayor a 0'
            });
        }

        if (!credito.ahorro) {
            credito.ahorro = { montoTotal: 0, pagosAhorro: [] };
        }
        if (!credito.ahorro.pagosAhorro) {
            credito.ahorro.pagosAhorro = [];
        }

        credito.ahorro.pagosAhorro.push({
            monto,
            efectivo: efectivo || 0,
            transferencia: transferencia || 0,
            tarjeta: tarjeta || 0,
            deposito: deposito || 0,
            fecha: fecha || new Date(),
            ubicacion
        });

        credito.ahorro.montoTotal = credito.ahorro.pagosAhorro.reduce((total, p) => total + (p.monto || 0), 0);

        await credito.save();

        logAccion(req, 'REGISTRAR_AHORRO', {
            descripcion: `Ahorro de $${monto} registrado en Crédito ${id} (Nuevo total ahorro: $${credito.ahorro.montoTotal})`,
            datos: { creditoId: id, monto, efectivo, transferencia, deposito, tarjeta, fecha },
            resultado: { creditoId: id, nuevoMontoTotalAhorro: credito.ahorro.montoTotal, totalPagosAhorro: credito.ahorro.pagosAhorro.length }
        });

        res.json({
            ok: true,
            msg: 'Ahorro registrado correctamente',
            credito
        });

    } catch (error) {
        logError(req, 'REGISTRAR_AHORRO_ERROR', error, { creditoId: req.params.id, body: req.body });
        res.status(500).json({
            ok: false,
            msg: 'Error al registrar ahorro',
            error: error.message
        });
    }
};

/**
 * Helper para consolidar pagos en créditos individuales
 */
function consolidarPagosIndividual(pagos = []) {
    if (!pagos || pagos.length === 0) return [];

    const grupos = [];
    const visitados = new Set();

    for (let i = 0; i < pagos.length; i++) {
        if (visitados.has(i)) continue;
        const p1 = pagos[i];
        const grupo = [p1];
        visitados.add(i);

        const fecha1 = p1.fechaPago ? new Date(p1.fechaPago) : null;
        const recibo1 = p1.numeroRecibo !== undefined && p1.numeroRecibo !== null && String(p1.numeroRecibo).trim() !== ''
            ? String(p1.numeroRecibo).trim()
            : null;

        if (recibo1 && fecha1) {
            for (let j = i + 1; j < pagos.length; j++) {
                if (visitados.has(j)) continue;
                const p2 = pagos[j];
                const recibo2 = p2.numeroRecibo !== undefined && p2.numeroRecibo !== null && String(p2.numeroRecibo).trim() !== ''
                    ? String(p2.numeroRecibo).trim()
                    : null;
                const fecha2 = p2.fechaPago ? new Date(p2.fechaPago) : null;

                if (recibo1 === recibo2 && fecha2) {
                    const difMs = Math.abs(fecha1.getTime() - fecha2.getTime());
                    const mismoDia = fecha1.toDateString() === fecha2.toDateString();
                    if (mismoDia || difMs < 10 * 60 * 1000) {
                        grupo.push(p2);
                        visitados.add(j);
                    }
                }
            }
        }

        if (grupo.length === 1) {
            grupos.push(typeof p1.toObject === 'function' ? p1.toObject() : { ...p1 });
        } else {
            const semanaPrincipal = Math.min(...grupo.map(g => Number(g.numeroPago) || 1));
            const montoPagadoTotal = grupo.reduce((sum, g) => sum + (Number(g.montoPagado) || 0), 0);
            const efectivoTotal = grupo.reduce((sum, g) => sum + (Number(g.efectivoCredito) || 0), 0);
            const transferenciaTotal = grupo.reduce((sum, g) => sum + (Number(g.transferenciaCredito) || 0), 0);
            const tarjetaTotal = grupo.reduce((sum, g) => sum + (Number(g.tarjetaCredito) || 0), 0);
            const depositoTotal = grupo.reduce((sum, g) => sum + (Number(g.depositoCredito) || 0), 0);
            const ahorroTotal = grupo.reduce((sum, g) => sum + (Number(g.montoAhorro) || 0), 0);
            const solidarioTotal = grupo.reduce((sum, g) => sum + (Number(g.montoSolidario) || 0), 0);

            const metodos = [];
            if (efectivoTotal > 0) metodos.push('EFECTIVO');
            if (transferenciaTotal > 0) metodos.push('TRANSFERENCIA');
            if (depositoTotal > 0) metodos.push('DEPOSITO');
            if (tarjetaTotal > 0) metodos.push('TARJETA');
            let metodoFinal = grupo[0].metodoPago || 'EFECTIVO';
            if (metodos.length > 1) metodoFinal = 'MIXTO';
            else if (metodos.length === 1) metodoFinal = metodos[0];

            const baseObj = typeof grupo[0].toObject === 'function' ? grupo[0].toObject() : { ...grupo[0] };
            const consolidado = {
                ...baseObj,
                numeroPago: semanaPrincipal,
                montoPagado: montoPagadoTotal,
                efectivoCredito: efectivoTotal,
                transferenciaCredito: transferenciaTotal,
                tarjetaCredito: tarjetaTotal,
                depositoCredito: depositoTotal,
                montoAhorro: ahorroTotal,
                montoSolidario: solidarioTotal,
                metodoPago: metodoFinal,
                esAdelanto: grupo.every(g => g.esAdelanto),
                esAtraso: grupo.some(g => g.esAtraso && !g.esAdelanto),
                totalPagado: Math.max(...grupo.map(g => Number(g.totalPagado) || 0))
            };
            grupos.push(consolidado);
        }
    }
    return grupos;
}

exports.consolidarPagosIndividual = consolidarPagosIndividual;