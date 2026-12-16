package com.homepantry.app.data

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ImageCompressionTest {
    @Test fun `images already within the max side are left unchanged`() {
        assertEquals(800 to 600, computeResizedDimensions(800, 600, maxSide = 1024))
    }

    @Test fun `landscape image is scaled down keeping aspect ratio`() {
        assertEquals(1024 to 576, computeResizedDimensions(2048, 1152, maxSide = 1024))
    }

    @Test fun `portrait image is scaled down keeping aspect ratio`() {
        assertEquals(576 to 1024, computeResizedDimensions(1152, 2048, maxSide = 1024))
    }

    @Test fun `square image exactly at the limit is unchanged`() {
        assertEquals(1024 to 1024, computeResizedDimensions(1024, 1024, maxSide = 1024))
    }

    @Test fun `la subida a la carpeta usa la mejor calidad que cabe en el límite`() {
        val tried = mutableListOf<Int>()
        val jpeg = firstJpegUnder(maxBytes = 500, qualities = listOf(90, 80, 70)) { quality ->
            tried += quality
            ByteArray(quality * 6)
        }
        assertArrayEquals(ByteArray(480), jpeg)
        assertEquals("no comprime más de lo necesario", listOf(90, 80), tried)
    }

    @Test fun `si ninguna calidad cabe, no se sube nada`() {
        assertNull(firstJpegUnder(maxBytes = 10, qualities = listOf(90, 50)) { ByteArray(100) })
    }
}
