"""
Security module for Kaznachei application.
Handles PIN/password hashing and verification.
"""
import sqlite3
import hashlib
import os
import time
from typing import Optional


class SecurityModule:
    """Manages PIN/password security."""
    
    MAX_LOGIN_ATTEMPTS = 10
    LOGIN_TIMEOUT_SECONDS = 60
    
    def __init__(self, db_connection: sqlite3.Connection):
        self.db = db_connection
        self.attempts = 0
        self.last_attempt_time: Optional[float] = None
        self.is_locked = False
    
    def _generate_salt(self) -> str:
        return os.urandom(16).hex()
    
    def _hash_pin(self, pin: str, salt: str) -> str:
        return hashlib.pbkdf2_hmac('sha256', pin.encode(), salt.encode(), 100000).hex()
    
    def set_pin(self, pin: str) -> None:
        """Set or update PIN/password."""
        salt = self._generate_salt()
        pin_hash = self._hash_pin(pin, salt)
        
        self.db.execute(
            "INSERT OR REPLACE INTO app_settings (key, value) VALUES ('pin_hash', ?)",
            (f"{salt}:{pin_hash}",)
        )
        self.db.commit()
    
    def verify_pin(self, pin: str) -> bool:
        """Verify PIN/password. Returns True if correct."""
        if self.is_locked:
            return False
        
        row = self.db.execute(
            "SELECT value FROM app_settings WHERE key = 'pin_hash'"
        ).fetchone()
        
        if not row:
            return False
        
        stored = row[0]
        salt, stored_hash = stored.split(':', 1)
        pin_hash = self._hash_pin(pin, salt)
        
        if pin_hash == stored_hash:
            self.attempts = 0
            return True
        else:
            self.attempts += 1
            self.last_attempt_time = time.time()
            
            if self.attempts >= self.MAX_LOGIN_ATTEMPTS:
                self.is_locked = True
            
            return False
    
    def pin_exists(self) -> bool:
        """Check if PIN is set."""
        row = self.db.execute(
            "SELECT value FROM app_settings WHERE key = 'pin_hash'"
        ).fetchone()
        return row is not None and row[0] is not None
    
    def get_remaining_lock_time(self) -> int:
        """Get remaining lock time in seconds."""
        if not self.is_locked or not self.last_attempt_time:
            return 0
        
        elapsed = time.time() - self.last_attempt_time
        remaining = self.LOGIN_TIMEOUT_SECONDS - elapsed
        
        if remaining <= 0:
            self.is_locked = False
            self.attempts = 0
            return 0
        
        return int(remaining)
    
    def reset_attempts(self):
        """Reset login attempts counter."""
        self.attempts = 0
        self.is_locked = False
        self.last_attempt_time = None
