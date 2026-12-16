package com.homepantry.app.ui

import android.content.Context
import android.net.Uri
import androidx.core.net.toUri
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.homepantry.app.data.GeminiApiKeyStore
import com.homepantry.app.data.ImageCompressor
import com.homepantry.app.data.InboxTicket
import com.homepantry.app.data.ParsedReceipt
import com.homepantry.app.data.ReceiptScanDraft
import com.homepantry.app.data.ReceiptScanDraftStore
import com.homepantry.app.data.detectReceiptDate
import com.homepantry.app.data.parseReceiptLines
import com.homepantry.app.data.receiptScanDraft
import com.homepantry.app.data.recognizeReceiptTextLines
import com.homepantry.app.data.ProductAlias
import com.homepantry.app.data.recognizeReceiptWithGemini
import com.homepantry.app.data.TicketInboxRepository
import com.homepantry.app.data.toParsedReceipt
import java.util.Date
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.FlowPreview
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.catch
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.debounce
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull

/** Espera máxima a la foto de un ticket de la bandeja: sin red, Firestore no llega a contestar. */
private const val INBOX_PHOTO_TIMEOUT_MS = 10_000L

/** Resultado de mandar fotos a la carpeta compartida, para el aviso de Gastos. */
data class SentToFolder(val sent: Int, val failed: Int)

/** Textos (ya resueltos) de los avisos de la lectura del ticket. */
data class ReceiptScanMessages(
    /** Gemini falló y se usó el OCR clásico; recibe el motivo. */
    val geminiFallback: (String) -> String,
    val ocrError: String,
    val ocrEmpty: String
)

/**
 * Lectura de un ticket y su borrador de revisión. Antes vivían en el estado de la pantalla de
 * Gastos y se perdían al girar el móvil o salir de ella. Aquí la lectura corre en el scope del
 * ViewModel (sigue aunque se salga de la pantalla) y el borrador se guarda en disco, como el
 * del menú, porque Gemini es lento y de pago.
 */
@OptIn(FlowPreview::class)
class ReceiptScanViewModel(
    private val draftStore: ReceiptScanDraftStore,
    private val inboxRepository: TicketInboxRepository
) : ViewModel() {

    /** Tickets de la carpeta del NAS por revisar. Si falla, Gastos sigue igual, solo sin la bandeja. */
    val inbox: StateFlow<List<InboxTicket>> = inboxRepository.observeTickets()
        .catch { emit(emptyList()) }
        .stateIn(viewModelScope, SharingStarted.Eagerly, emptyList())

    private val _sentToFolder = MutableStateFlow<SentToFolder?>(null)
    val sentToFolder: StateFlow<SentToFolder?> = _sentToFolder.asStateFlow()

    /**
     * Manda las fotos a la carpeta compartida a través de la cola de Firestore, sin leerlas: las lee
     * el NAS con su clave en la siguiente ejecución y aparecen en la bandeja. Una foto que no se puede
     * abrir o no cabe se cuenta como fallida y no para las demás.
     */
    fun sendToSharedFolder(context: Context, uris: List<Uri>) {
        if (uris.isEmpty()) return
        val appContext = context.applicationContext
        viewModelScope.launch {
            var sent = 0
            var failed = 0
            for (uri in uris) {
                val jpeg = try {
                    withContext(Dispatchers.Default) { ImageCompressor.compressForUpload(appContext, uri) }
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    null
                } catch (e: OutOfMemoryError) {
                    // Una foto enorme no debe tumbar la app: cuenta como fallida y se sigue con las demás.
                    null
                }
                if (jpeg == null) {
                    failed++
                    continue
                }
                try {
                    inboxRepository.queueUpload(jpeg)
                    sent++
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    failed++
                }
            }
            _sentToFolder.value = SentToFolder(sent, failed)
        }
    }

    fun clearSentToFolder() {
        _sentToFolder.value = null
    }

    private val _scanning = MutableStateFlow(false)
    val scanning: StateFlow<Boolean> = _scanning.asStateFlow()

    private val _draft = MutableStateFlow<ReceiptScanDraft?>(null)
    val draft: StateFlow<ReceiptScanDraft?> = _draft.asStateFlow()

    init {
        viewModelScope.launch {
            // Primero se recupera el borrador del disco y después se guarda cada cambio (agrupando
            // las pulsaciones seguidas); en este orden el null inicial no lo borra.
            val saved = draftStore.load()
            if (saved != null && _draft.value == null && !_scanning.value) _draft.value = saved
            _draft.debounce(300).collectLatest { draft ->
                try {
                    draftStore.save(draft)
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    // Sin disco el borrador sigue en memoria; no merece la pena molestar.
                }
            }
        }
    }

    /**
     * Lee el ticket de [uri] con Gemini (si hay clave) y, si falla o no hay clave, con el OCR
     * clásico. El resultado queda como borrador para revisarlo. Ignora la llamada si ya hay una
     * lectura en marcha o un borrador sin cerrar.
     */
    fun scanReceipt(
        context: Context,
        uri: Uri,
        apiKeyStore: GeminiApiKeyStore,
        messages: ReceiptScanMessages,
        aliases: Map<String, ProductAlias> = emptyMap()
    ) {
        if (_scanning.value || _draft.value != null) return
        _scanning.value = true
        // Solo el contexto de la aplicación: el de la actividad no debe sobrevivir en el ViewModel.
        val appContext = context.applicationContext
        viewModelScope.launch {
            try {
                val apiKey = apiKeyStore.getApiKey()
                var parsed = ParsedReceipt(store = null, lines = emptyList())
                var geminiFailureReason: String? = null

                if (apiKey != null) {
                    try {
                        parsed = recognizeReceiptWithGemini(appContext, uri, apiKey, apiKeyStore.getModel())
                    } catch (e: CancellationException) {
                        throw e
                    } catch (e: Exception) {
                        geminiFailureReason = e.message ?: "error desconocido"
                    }
                }

                var classicFailed = false
                if (apiKey == null || geminiFailureReason != null) {
                    val textLines = try {
                        recognizeReceiptTextLines(appContext, uri)
                    } catch (e: CancellationException) {
                        throw e
                    } catch (e: Exception) {
                        classicFailed = true
                        emptyList()
                    }
                    parsed = ParsedReceipt(
                        store = null,
                        lines = parseReceiptLines(textLines),
                        date = detectReceiptDate(textLines, Date())
                    )
                }

                // El aviso va dentro de la hoja de revisión: un Snackbar quedaría detrás de ella.
                val notice = when {
                    geminiFailureReason != null -> messages.geminiFallback(geminiFailureReason)
                    classicFailed -> messages.ocrError
                    parsed.lines.isEmpty() -> messages.ocrEmpty
                    else -> null
                }
                _draft.value = receiptScanDraft(parsed, uri.toString(), notice, aliases, geminiFailed = geminiFailureReason != null)
            } finally {
                _scanning.value = false
            }
        }
    }

    /**
     * Abre en la revisión un ticket que ya leyó el NAS: no gasta otra lectura. Sigue en la bandeja
     * hasta guardarlo, así que salir de la revisión no lo pierde. Si la foto no llega a tiempo se
     * revisa sin ella: hay una copia en la carpeta del NAS.
     */
    fun openInboxTicket(context: Context, ticket: InboxTicket, notice: String?, aliases: Map<String, ProductAlias>) {
        if (_scanning.value || _draft.value != null) return
        _scanning.value = true
        val appContext = context.applicationContext
        viewModelScope.launch {
            try {
                val photo = try {
                    withTimeoutOrNull(INBOX_PHOTO_TIMEOUT_MS) { inboxRepository.downloadPhoto(appContext, ticket.id) }
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    null
                }
                _draft.value = receiptScanDraft(
                    ticket.toParsedReceipt(), photo?.toString(), notice, aliases, inboxId = ticket.id
                )
            } finally {
                _scanning.value = false
            }
        }
    }

    /**
     * Quita un ticket de la bandeja (guardado o descartado). Sin esperar: sin red, Firestore lo borra
     * en local al momento y en el servidor cuando vuelve la conexión.
     */
    fun removeInboxTicket(id: String) {
        viewModelScope.launch {
            try {
                inboxRepository.delete(id)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                // Sigue en la bandeja y se puede volver a quitar; el listener lo enseña.
            }
        }
    }

    /**
     * Vuelve a leer con Gemini la foto del borrador cuando la lectura falló (cuota, saturación, red):
     * así no hace falta repetir la foto ni salir y volver a entrar. Lo leído y corregido con el OCR
     * clásico se sustituye por la nueva lectura; si Gemini vuelve a fallar, queda otra vez el OCR.
     */
    fun retryWithGemini(
        context: Context,
        apiKeyStore: GeminiApiKeyStore,
        messages: ReceiptScanMessages,
        aliases: Map<String, ProductAlias> = emptyMap()
    ) {
        val current = _draft.value ?: return
        val photo = current.photoUri ?: return
        if (_scanning.value || _saving.value) return
        _draft.value = null
        scanReceipt(context, photo.toUri(), apiKeyStore, messages, aliases)
    }

    /** Cambios del usuario al revisar (supermercado, fecha, líneas). */
    fun updateDraft(draft: ReceiptScanDraft) {
        if (_draft.value != null) _draft.value = draft
    }

    private val _saving = MutableStateFlow(false)
    val saving: StateFlow<Boolean> = _saving.asStateFlow()

    private val _saveFailed = MutableStateFlow(false)
    val saveFailed: StateFlow<Boolean> = _saveFailed.asStateFlow()

    /**
     * Guarda el borrador con [save] y solo lo descarta si ha ido bien; si falla se queda para
     * reintentar. Corre aquí y no en la hoja: girar el móvil a mitad no deja el ticket a medias
     * ni lo vuelve a ofrecer ya guardado (lo que acabaría duplicándolo).
     */
    fun saveDraft(save: suspend (ParsedReceipt, Uri?, List<ProductAlias>) -> Boolean) {
        val draft = _draft.value ?: return
        if (_saving.value) return
        _saving.value = true
        _saveFailed.value = false
        viewModelScope.launch {
            try {
                if (save(draft.toParsedReceipt(), draft.photoUri?.let(Uri::parse), draft.aliasesToSave())) {
                    draft.inboxId?.let(::removeInboxTicket)
                    _draft.value = null
                } else {
                    _saveFailed.value = true
                }
            } finally {
                _saving.value = false
            }
        }
    }

    /** Se descarta (o ya se ha guardado): el borrador sobra. */
    fun discardDraft() {
        if (_saving.value) return
        _draft.value = null
        _saveFailed.value = false
    }
}
