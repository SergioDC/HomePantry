package com.homepantry.app.data

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class TicketInboxTest {

    private val today = parseIsoReceiptDate("2026-12-16")!!
    private val ticket = InboxTicket(
        id = "abc",
        store = " Lidl ",
        date = "2026-12-14",
        total = 3.5,
        lines = listOf(
            InboxTicketLine("ARANDANO 300GR", 2.5, productName = "Arándanos", packSize = 0.5, packUnit = "KG"),
            InboxTicketLine("PLATANO", 1.0, 0.85, Unit.KG.name)
        )
    )

    @Test fun `pasa a ticket leido con la fecha y el envase impreso por delante del de Gemini`() {
        val parsed = ticket.toParsedReceipt(today)
        assertEquals("Lidl", parsed.store)
        assertEquals(parseIsoReceiptDate("2026-12-14"), parsed.date)
        assertEquals(PackSize(0.3, "KG"), parsed.lines[0].pack)
        assertEquals("Arándanos", parsed.lines[0].productName)
        assertEquals(0.85, parsed.lines[1].quantity, 0.0)
        assertEquals(Unit.KG.name, parsed.lines[1].unit)
        assertNull(parsed.lines[1].pack)
    }

    @Test fun `sin tienda ni fecha verosimil quedan por elegir`() {
        val parsed = ticket.copy(store = "  ", date = "2027-01-01").toParsedReceipt(today)
        assertNull(parsed.store)
        assertNull(parsed.date)
        assertNull(ticket.copy(date = null).toParsedReceipt(today).date)
    }

    @Test fun `descarta lineas sin nombre o sin precio y corrige unidades raras`() {
        val parsed = ticket.copy(
            lines = listOf(
                InboxTicketLine("", 1.0), InboxTicketLine("X", 0.0), InboxTicketLine("PAN", 1.0, 0.0, "CAJA")
            )
        ).toParsedReceipt(today)
        assertEquals(listOf(ParsedReceiptLine("PAN", 1.0, 1.0, Unit.UD.name)), parsed.lines)
    }

    @Test fun `avisa solo si hay total impreso y las lineas no lo suman`() {
        assertFalse(ticket.totalMismatch())
        assertTrue(ticket.copy(total = 3.52).totalMismatch())
        assertFalse(ticket.copy(total = null).totalMismatch())
        // Sumar decimales en coma flotante no debe dar un aviso falso.
        assertFalse(ticket.copy(total = 0.3, lines = List(3) { InboxTicketLine("A", 0.1) }).totalMismatch())
    }
}
