package com.homepantry.app.data

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Matrix
import android.net.Uri
import androidx.core.graphics.scale
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream

private const val MAX_PHOTO_SIDE = 1024
private const val JPEG_QUALITY = 80

/** Lo mismo que reduce el NAS antes de mandar la foto a Gemini: más no mejora la lectura. */
private const val UPLOAD_MAX_SIDE = 2000

/** Un documento de Firestore admite 1 MiB; el resto es margen para los otros campos. */
const val UPLOAD_MAX_BYTES = 900_000
private val UPLOAD_QUALITIES = listOf(85, 75, 65, 55, 45)

/**
 * Codifica con la primera calidad de [qualities] (de mejor a peor) que quede en [maxBytes], sin
 * probar las siguientes. Null si ninguna cabe.
 */
fun firstJpegUnder(maxBytes: Int, qualities: List<Int>, encode: (Int) -> ByteArray): ByteArray? =
    qualities.asSequence().map(encode).firstOrNull { it.size <= maxBytes }

/**
 * Calcula el tamaño destino manteniendo el ratio de aspecto, sin superar
 * `maxSide` en el lado mayor (cierre de huecos §6: compresión ligera de fotos).
 */
fun computeResizedDimensions(width: Int, height: Int, maxSide: Int = MAX_PHOTO_SIDE): Pair<Int, Int> {
    require(width > 0 && height > 0) { "width and height must be positive" }
    val largestSide = maxOf(width, height)
    if (largestSide <= maxSide) return width to height
    val scale = maxSide.toDouble() / largestSide
    val newWidth = (width * scale).toInt().coerceAtLeast(1)
    val newHeight = (height * scale).toInt().coerceAtLeast(1)
    return newWidth to newHeight
}

/**
 * Redimensiona y recomprime una foto local antes de subirla a Storage.
 * Sin test unitario (depende de android.graphics.Bitmap, sin Robolectric en
 * este proyecto) — se verifica manualmente añadiendo una foto en la app.
 */
object ImageCompressor {
    /**
     * Cualquier fallo al decodificar/reescalar/escribir (fichero corrupto,
     * `cacheDir` sin espacio, etc.) hace que se suba la foto original sin
     * comprimir en vez de tumbar la corrutina que llama a esto -- mismo
     * criterio que ya usa esta función cuando `decodeStream` devuelve null.
     */
    fun compress(context: Context, sourceUri: Uri): Uri {
        return try {
            val upright = decodeUpright(context, sourceUri, MAX_PHOTO_SIDE) ?: return sourceUri
            val outFile = File.createTempFile("compressed_", ".jpg", context.cacheDir)
            FileOutputStream(outFile).use { out ->
                upright.compress(Bitmap.CompressFormat.JPEG, JPEG_QUALITY, out)
            }
            Uri.fromFile(outFile)
        } catch (e: Exception) {
            sourceUri
        }
    }

    /**
     * La foto que se manda a la carpeta compartida: hasta 2000 px y por debajo de [UPLOAD_MAX_BYTES],
     * porque va dentro de un documento de Firestore. Null si no se puede abrir o no cabe; lanza los
     * errores de lectura para que quien llama cuente la foto como fallida.
     */
    fun compressForUpload(context: Context, sourceUri: Uri): ByteArray? {
        val upright = decodeUpright(context, sourceUri, UPLOAD_MAX_SIDE) ?: return null
        return firstJpegUnder(UPLOAD_MAX_BYTES, UPLOAD_QUALITIES) { quality ->
            ByteArrayOutputStream().also { upright.compress(Bitmap.CompressFormat.JPEG, quality, it) }.toByteArray()
        }
    }

    /**
     * Decodifica la foto reducida a [maxSide] y derecha. Se decodifica ya reducida (potencia de 2 por
     * encima de [maxSide]): cargarla a resolución completa de cámara solo para reducirla después
     * gastaba decenas de MB. Null si no es una imagen.
     */
    // El lint de Kotlin 2 no ve el `.use {}` que cierra el flujo de inJustDecodeBounds (falso positivo).
    @SuppressLint("Recycle")
    private fun decodeUpright(context: Context, sourceUri: Uri, maxSide: Int): Bitmap? {
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        context.contentResolver.openInputStream(sourceUri).use { stream ->
            BitmapFactory.decodeStream(stream, null, bounds)
        }
        val sampleSize = if (bounds.outWidth > 0 && bounds.outHeight > 0) {
            computeInSampleSize(bounds.outWidth, bounds.outHeight, maxSide)
        } else {
            1
        }
        val decodeOptions = BitmapFactory.Options().apply { inSampleSize = sampleSize }
        val original = context.contentResolver.openInputStream(sourceUri).use { stream ->
            BitmapFactory.decodeStream(stream, null, decodeOptions)
        } ?: return null

        val (targetWidth, targetHeight) = computeResizedDimensions(original.width, original.height, maxSide)
        val resized = if (targetWidth == original.width && targetHeight == original.height) {
            original
        } else {
            original.scale(targetWidth, targetHeight)
        }

        // El JPEG nuevo no lleva EXIF: sin rotar los píxeles, una foto en vertical se subía tumbada.
        val rotationDegrees = readExifRotationDegrees(context, sourceUri)
        return if (rotationDegrees == 0) {
            resized
        } else {
            val matrix = Matrix().apply { postRotate(rotationDegrees.toFloat()) }
            Bitmap.createBitmap(resized, 0, 0, resized.width, resized.height, matrix, true)
        }
    }
}
