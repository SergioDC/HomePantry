package com.homepantry.app.ui.screens

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.Inbox
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.ListItem
import androidx.compose.material3.ListItemDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.homepantry.app.R
import com.homepantry.app.data.InboxTicket
import com.homepantry.app.data.linesTotal
import com.homepantry.app.data.parseIsoReceiptDate
import com.homepantry.app.data.totalMismatch
import com.homepantry.app.ui.components.StripedCard
import com.homepantry.app.ui.components.euros
import java.text.SimpleDateFormat
import java.util.Locale

/** Aviso en Gastos de que hay tickets de la carpeta del NAS por revisar. */
@Composable
fun TicketInboxBanner(count: Int, onClick: () -> Unit, modifier: Modifier = Modifier) {
    Card(
        onClick = onClick,
        modifier = modifier.fillMaxWidth(),
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.primaryContainer)
    ) {
        ListItem(
            leadingContent = { Icon(Icons.Filled.Inbox, contentDescription = null) },
            headlineContent = { Text(pluralStringResource(R.plurals.ticket_inbox_pending, count, count)) },
            supportingContent = { Text(stringResource(R.string.ticket_inbox_hint)) },
            trailingContent = { Icon(Icons.AutoMirrored.Filled.KeyboardArrowRight, contentDescription = null) },
            colors = ListItemDefaults.colors(containerColor = Color.Transparent)
        )
    }
}

/** Tickets leídos por el NAS: tocar uno lo abre para revisarlo; la papelera lo descarta sin guardar nada. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun TicketInboxSheet(
    tickets: List<InboxTicket>,
    colorOf: (String) -> Color,
    onOpen: (InboxTicket) -> Unit,
    onDelete: (InboxTicket) -> Unit,
    onDismiss: () -> Unit
) {
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    val dayFormat = remember { SimpleDateFormat("d MMM yyyy", Locale.forLanguageTag("es-ES")) }
    var pendingDelete by remember { mutableStateOf<InboxTicket?>(null) }

    ModalBottomSheet(onDismissRequest = onDismiss, sheetState = sheetState) {
        LazyColumn(
            modifier = Modifier.fillMaxWidth().navigationBarsPadding(),
            contentPadding = PaddingValues(start = 16.dp, end = 16.dp, bottom = 16.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp)
        ) {
            item(key = "title") {
                Text(stringResource(R.string.ticket_inbox_title), style = MaterialTheme.typography.titleLarge)
            }
            items(tickets, key = { it.id }) { ticket ->
                val date = parseIsoReceiptDate(ticket.date)?.let(dayFormat::format)
                    ?: stringResource(R.string.ticket_inbox_no_date)
                StripedCard(color = colorOf(ticket.store), onClick = { onOpen(ticket) }) {
                    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                        Text(
                            text = ticket.store.ifEmpty { stringResource(R.string.purchase_history_no_store) },
                            style = MaterialTheme.typography.titleMedium,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f)
                        )
                        Text(euros(ticket.linesTotal()), style = MaterialTheme.typography.titleMedium)
                        IconButton(onClick = { pendingDelete = ticket }) {
                            Icon(
                                Icons.Filled.Delete,
                                contentDescription = stringResource(R.string.ticket_inbox_delete_cd),
                                tint = MaterialTheme.colorScheme.error
                            )
                        }
                    }
                    Text(
                        text = pluralStringResource(R.plurals.spend_ticket_line, ticket.lines.size, date, ticket.lines.size),
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant
                    )
                    val printed = ticket.total
                    if (printed != null && ticket.totalMismatch()) {
                        Text(
                            text = stringResource(R.string.ticket_inbox_mismatch, euros(printed)),
                            style = MaterialTheme.typography.labelLarge,
                            color = MaterialTheme.colorScheme.error,
                            modifier = Modifier.padding(top = 4.dp)
                        )
                    }
                }
            }
        }
    }

    pendingDelete?.let { ticket ->
        AlertDialog(
            onDismissRequest = { pendingDelete = null },
            title = { Text(stringResource(R.string.ticket_inbox_delete_title)) },
            text = { Text(stringResource(R.string.ticket_inbox_delete_text)) },
            confirmButton = {
                TextButton(onClick = {
                    pendingDelete = null
                    onDelete(ticket)
                }) { Text(stringResource(R.string.ticket_inbox_delete_confirm), color = MaterialTheme.colorScheme.error) }
            },
            dismissButton = {
                TextButton(onClick = { pendingDelete = null }) { Text(stringResource(R.string.purchase_ticket_delete_cancel)) }
            }
        )
    }
}
