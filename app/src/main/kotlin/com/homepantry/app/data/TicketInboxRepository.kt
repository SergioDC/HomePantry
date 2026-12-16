package com.homepantry.app.data

import android.content.Context
import android.net.Uri
import androidx.core.content.FileProvider
import com.google.firebase.firestore.Blob
import com.google.firebase.firestore.FieldValue
import com.google.firebase.firestore.FirebaseFirestore
import com.google.firebase.firestore.Query
import java.io.File
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.callbackFlow
import kotlinx.coroutines.tasks.await
import kotlinx.coroutines.withContext

/** Bandeja de tickets leídos por el NAS. Los escribe `tools/tickets`; la app los lee y los borra. */
class TicketInboxRepository(
    private val firestore: FirebaseFirestore,
    private val householdCode: String
) {
    private fun household() = firestore.collection("households").document(householdCode)
    private fun tickets() = household().collection("ticketInbox")
    // Aparte para que escuchar la bandeja no descargue todas las fotos.
    private fun photos() = household().collection("ticketInboxPhotos")
    // Fotos mandadas a la carpeta compartida: el NAS las saca de aquí a la carpeta en cada ejecución.
    private fun uploads() = household().collection("ticketUploads")

    /**
     * Deja la foto en la cola para el NAS. Sin esperar al servidor: sin red, Firestore la guarda en
     * el móvil y la sube al volver la conexión, así que se puede mandar desde la tienda.
     */
    fun queueUpload(jpeg: ByteArray) {
        uploads().document().set(mapOf("jpeg" to Blob.fromBytes(jpeg), "createdAt" to FieldValue.serverTimestamp()))
    }

    /** Los más antiguos primero: es el orden en que se dejaron en la carpeta. */
    fun observeTickets(): Flow<List<InboxTicket>> = callbackFlow {
        val registration = tickets()
            .orderBy("createdAt", Query.Direction.ASCENDING)
            .addSnapshotListener { snapshot, error ->
                if (error != null) {
                    close(error)
                    return@addSnapshotListener
                }
                trySend(snapshot?.documents?.mapNotNull { it.toObject(InboxTicket::class.java) } ?: emptyList())
            }
        awaitClose { registration.remove() }
    }

    /**
     * Deja la foto en un fichero temporal, como si la acabara de hacer la cámara: así al guardar sigue
     * el mismo camino (compresión y subida a Storage). Null si el ticket no tiene foto.
     */
    suspend fun downloadPhoto(context: Context, id: String): Uri? {
        val bytes = photos().document(id).get().await().getBlob("jpeg")?.toBytes() ?: return null
        return withContext(Dispatchers.IO) {
            val file = File.createTempFile("receipt_", ".jpg", context.cacheDir)
            file.writeBytes(bytes)
            FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", file)
        }
    }

    /** Quita el ticket y su foto de la bandeja. La copia comprimida de la carpeta del NAS no se toca. */
    suspend fun delete(id: String) {
        val batch = firestore.batch()
        batch.delete(tickets().document(id))
        batch.delete(photos().document(id))
        batch.commit().await()
    }
}
