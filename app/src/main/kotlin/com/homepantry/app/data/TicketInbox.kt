package com.homepantry.app.data

import com.google.firebase.firestore.DocumentId
import java.util.Date
import kotlin.math.abs

/**
 * Ticket que el NAS ha leído de la carpeta compartida (`tools/tickets`) y espera revisión. La app no
 * lo crea: lo abre en la hoja de revisión de siempre y lo borra de la bandeja al guardarlo.
 *
 * households/{householdCode}/ticketInbox/{id}; su foto, en ticketInboxPhotos/{id}
 */
data class InboxTicket(
    @DocumentId
    val id: String = "",
    val store: String = "",
    /** "YYYY-MM-DD" tal y como lo leyó Gemini; null si no se leía. */
    val date: String? = null,
    /** Total impreso en el ticket, para avisar si las líneas no suman lo mismo. */
    val total: Double? = null,
    val lines: List<InboxTicketLine> = emptyList(),
    val createdAt: Date? = null
)

data class InboxTicketLine(
    val name: String = "",
    val price: Double = 0.0,
    val quantity: Double = 1.0,
    val unit: String = Unit.UD.name,
    val productName: String = "",
    val packSize: Double? = null,
    val packUnit: String? = null
)

/** Suma de las líneas leídas. */
fun InboxTicket.linesTotal(): Double = lines.sumOf { it.price }

/**
 * Las líneas no suman el total impreso: falta o sobra algo, o hay un precio mal leído. Sin total
 * impreso no se puede saber. El margen es por los decimales, no por redondeos del ticket.
 */
fun InboxTicket.totalMismatch(): Boolean = total != null && abs(linesTotal() - total) > 0.011

/** Mismo criterio que la lectura en el móvil: fecha verosímil y el tamaño impreso manda sobre el de Gemini. */
fun InboxTicket.toParsedReceipt(today: Date = Date()): ParsedReceipt = ParsedReceipt(
    store = store.trim().ifBlank { null },
    lines = lines.filter { it.name.isNotBlank() && it.price > 0 }.map { line ->
        ParsedReceiptLine(
            name = line.name.trim(),
            price = line.price,
            quantity = line.quantity.takeIf { it > 0 } ?: 1.0,
            unit = line.unit.takeIf { it in RECEIPT_UNITS } ?: Unit.UD.name,
            productName = line.productName.trim(),
            pack = splitPackSize(line.name).pack ?: geminiPack(line.packSize, line.packUnit)
        )
    },
    date = plausibleReceiptDate(parseIsoReceiptDate(date), today)
)
